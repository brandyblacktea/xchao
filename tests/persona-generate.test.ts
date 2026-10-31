import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
  fetchEngineMeta: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId } }),
}));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  routeAvailability: state.routeAvailability,
}));
vi.mock("@/ai/meta", () => ({ fetchEngineMeta: state.fetchEngineMeta }));

import { POST } from "@/app/api/saves/[id]/characters/[characterId]/persona/generate/route";
import {
  DELETE as personaDelete,
  GET as personaGet,
  PUT as personaPut,
} from "@/app/api/saves/[id]/characters/[characterId]/persona/route";
import { ModelUnavailableError } from "@/ai/openai-compatible";
import * as schema from "@/db/schema";
import { appUser, conversation, message, npcCard, save, saveFile } from "@/db/schema";
import { resolvePersonaTargetForGeneration } from "@/lib/chat/persona-generate-target";
import { resolvePersonaTarget } from "@/lib/chat/persona-store";
import { parsePersonaDraftOutput } from "@/lib/chat/persona-generate";
import { PERSONA_LIMITS } from "@/lib/chat/persona-fields";
import { PERSONA_GENERATE_SYS, buildPersonaGeneratePrompt } from "@/prompts/persona-generate";

/**
 * D⑥「一句话生成人设」：接口、模型调用、输出校验、幂等与租户/人物校验。
 *
 * 用同进程 PGlite + 假 runTask，不连真模型、不碰线上库。
 */

const TEST_WORLD = {
  turn: 3,
  date: "嘉靖元年三月中旬",
  roster: [
    { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "钱粮", since: 0 },
    { name: "秦惊鸿", post: "兵部", fac: "neige", org: "朝廷", fen: "兵部", since: 0 },
  ],
};

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

const mainClient = new PGlite();
const mainDb = drizzle(mainClient, { schema });
let userA = "";
let userB = "";
let saveA = "";
let saveB = "";
let saveOther = "";

async function makeSave(
  db: PgliteDatabase<typeof schema>,
  userId: string,
  name: string,
): Promise<string> {
  const [row] = await db.insert(save).values({ userId, name, rulesVersion: "test" }).returning();
  const world = Buffer.from(JSON.stringify(TEST_WORLD), "utf8");
  await db.insert(saveFile).values({
    saveId: row!.id,
    path: "world.json",
    content: world,
    size: world.byteLength,
    sha256: "world-sha",
  });
  return row!.id;
}

beforeAll(async () => {
  state.db = mainDb;
  await migrate(mainDb, { migrationsFolder: "drizzle" });
  const users = await mainDb
    .insert(appUser)
    .values([{ email: "d6-a@test.invalid" }, { email: "d6-b@test.invalid" }])
    .returning();
  userA = users[0]!.id;
  userB = users[1]!.id;
  saveA = await makeSave(mainDb, userA, "甲档");
  saveB = await makeSave(mainDb, userA, "乙档");
  saveOther = await makeSave(mainDb, userB, "他人档");
}, 60_000);

afterAll(async () => {
  await mainClient.close();
});

beforeEach(async () => {
  state.userId = userA;
  state.runTask.mockReset();
  state.routeAvailability.mockReset();
  state.routeAvailability.mockResolvedValue("configured");
  state.fetchEngineMeta.mockReset();
  state.fetchEngineMeta.mockResolvedValue({
    rosterDefaults: [
      { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "钱粮" },
      { name: "秦惊鸿", post: "兵部", fac: "neige", org: "朝廷", fen: "兵部" },
    ],
    roster: { 顾惜珠: "户部", 秦惊鸿: "兵部" },
  });
  state.runTask.mockResolvedValue({
    text: JSON.stringify({ persona: "谨慎寡言，重情念旧。", conduct: "凡事请旨，遇不公则据理力争。" }),
    model: "fake-model",
    inputTokens: 10,
    outputTokens: 20,
    ms: 5,
    fallback: false,
    providerName: "fake",
  });
  await mainDb.delete(message);
  await mainDb.delete(conversation);
  await mainDb.delete(npcCard);
  await mainDb.insert(npcCard).values({
    saveId: null,
    name: "顾惜珠",
    persona: "全局个性：谨慎寡言",
    conduct: "全局行事：凡事先请旨",
    voice: "全局口吻：简洁克制",
  });
});

function routeParams(saveId: string, characterId = "顾惜珠") {
  return { params: Promise.resolve({ id: saveId, characterId }) };
}

interface GenerateResponse {
  ok: boolean;
  code?: number;
  error?: string;
  data?: { persona?: string; conduct?: string; replayed?: boolean };
}

async function callPost(
  saveId: string,
  body: unknown,
  options: { key?: string | null; characterId?: string; status?: number } = {},
): Promise<GenerateResponse> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.key !== null) headers["idempotency-key"] = options.key ?? "d6-key";
  const response = await POST(
    new Request("http://localhost/api/persona/generate", {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    routeParams(saveId, options.characterId ?? "顾惜珠"),
  );
  expect(response.status).toBe(options.status ?? 200);
  return (await response.json()) as GenerateResponse;
}

async function callPersona(
  method: "GET" | "PUT" | "DELETE",
  saveId: string,
  options: { characterId?: string; body?: unknown; status?: number } = {},
): Promise<{
  status: number;
  body: { ok: boolean; error?: string; data?: { customized?: boolean; persona?: string | null; updatedAt?: string | null } };
}> {
  const init: RequestInit =
    method === "GET"
      ? {}
      : {
          method,
          headers: { "content-type": "application/json" },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        };
  const response =
    method === "GET"
      ? await personaGet(new Request("http://localhost/api/persona"), routeParams(saveId, options.characterId ?? "顾惜珠"))
      : method === "PUT"
        ? await personaPut(
            new Request("http://localhost/api/persona", init),
            routeParams(saveId, options.characterId ?? "顾惜珠"),
          )
        : await personaDelete(
            new Request("http://localhost/api/persona", init),
            routeParams(saveId, options.characterId ?? "顾惜珠"),
          );
  const body = (await response.json()) as {
    ok: boolean;
    error?: string;
    data?: { customized?: boolean; persona?: string | null; updatedAt?: string | null };
  };
  expect(response.status).toBe(options.status ?? 200);
  return { status: response.status, body };
}

describe("生成提示词（独立文件）", () => {
  it("带姓名、一句话描述、当前草稿与严格两键输出要求", () => {
    const prompt = buildPersonaGeneratePrompt({
      name: "顾惜珠",
      brief: "外柔内刚，办事谨慎",
      existing: { persona: "旧个性", conduct: "旧行事" },
    });
    expect(prompt.system).toBe(PERSONA_GENERATE_SYS);
    expect(prompt.system).toContain("只输出一个JSON对象");
    expect(prompt.user).toContain("顾惜珠");
    expect(prompt.user).toContain("外柔内刚，办事谨慎");
    expect(prompt.user).toContain("旧个性");
    expect(prompt.user).toContain("旧行事");
    expect(prompt.user).toContain("persona");
    expect(prompt.user).toContain("conduct");
    expect(prompt.user).toContain(`不超过 ${PERSONA_LIMITS.persona} 字`);
    expect(prompt.user).toContain(`不超过 ${PERSONA_LIMITS.conduct} 字`);
  });
});

describe("输出解析：严格两键、非空、不截断", () => {
  it("合法 JSON 返回 trim 后的两段", () => {
    expect(parsePersonaDraftOutput('{"persona":" 谨慎 ","conduct":" 敢言 "}')).toEqual({
      persona: "谨慎",
      conduct: "敢言",
    });
  });

  it("非法 JSON、多余字段、缺失字段、空值、超长都拒绝", () => {
    for (const text of [
      "不是 JSON",
      '{"persona":"p","conduct":"c","voice":"v"}',
      '{"persona":"p"}',
      '{"persona":"","conduct":"c"}',
      '{"persona":"p","conduct":"   "}',
      JSON.stringify({ persona: "字".repeat(PERSONA_LIMITS.persona + 1), conduct: "c" }),
      JSON.stringify({ persona: "p", conduct: "字".repeat(PERSONA_LIMITS.conduct + 1) }),
      '["p","c"]',
    ]) {
      expect(() => parsePersonaDraftOutput(text), text.slice(0, 30)).toThrow();
    }
  });
});

describe("接口：鉴权、输入与人物校验（失败前不调模型）", () => {
  it("缺少 Idempotency-Key 返回 400，不调用模型", async () => {
    const body = await callPost(saveA, { brief: "外柔内刚" }, { key: null, status: 400 });
    expect(body.ok).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });

  it("空白、超 500 字、请求体不是对象都返回 400，不调用模型", async () => {
    await callPost(saveA, { brief: "   " }, { status: 400 });
    await callPost(saveA, { brief: "字".repeat(PERSONA_LIMITS.brief + 1) }, { status: 400 });
    await callPost(saveA, "not-json", { status: 400 });
    await callPost(saveA, { brief: 123 }, { status: 400 });
    await callPost(saveA, { brief: "补充", extra: true }, { status: 400 });
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });

  it("跨用户与不存在人物返回 404，不调用模型", async () => {
    state.userId = userB;
    const cross = await callPost(saveA, { brief: "外柔内刚" }, { status: 404 });
    expect(cross.ok).toBe(false);
    state.userId = userA;
    await callPost(saveA, { brief: "外柔内刚" }, { characterId: "不存在的人", status: 404 });
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });
});

describe("接口：合法生成与只产生草稿", () => {
  it("合法输入走既有 npc_chat 路由与 userId/saveId，返回两段草稿，不写角色卡/会话/存档", async () => {
    const [beforeCard] = await mainDb.select().from(npcCard);
    const [beforeSave] = await mainDb.select().from(save).where(eq(save.id, saveA));
    const [beforeWorld] = await mainDb.select().from(saveFile).where(eq(saveFile.saveId, saveA));

    const body = await callPost(saveA, { brief: "外柔内刚，办事谨慎" }, { key: "d6-valid-1" });
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({
      persona: "谨慎寡言，重情念旧。",
      conduct: "凡事请旨，遇不公则据理力争。",
      replayed: false,
    });

    expect(state.runTask).toHaveBeenCalledTimes(1);
    const call = state.runTask.mock.calls[0]![0] as {
      taskKey: string;
      json?: boolean;
      saveId?: string;
      userId?: string;
      system: string;
      user: string;
    };
    expect(call.taskKey).toBe("npc_chat");
    expect(call.json).toBe(true);
    expect(call.saveId).toBe(saveA);
    expect(call.userId).toBe(userA);
    expect(call.system).toBe(PERSONA_GENERATE_SYS);
    expect(call.user).toContain("外柔内刚，办事谨慎");

    const [afterCard] = await mainDb.select().from(npcCard);
    expect(afterCard).toEqual(beforeCard);
    expect(await mainDb.select().from(conversation)).toHaveLength(0);
    expect(await mainDb.select().from(message)).toHaveLength(0);
    const [afterSave] = await mainDb.select().from(save).where(eq(save.id, saveA));
    expect(afterSave!.version).toBe(beforeSave!.version);
    const [afterWorld] = await mainDb.select().from(saveFile).where(eq(saveFile.saveId, saveA));
    expect(Buffer.from(afterWorld!.content).equals(Buffer.from(beforeWorld!.content))).toBe(true);
  });

  it("未配置模型：稳定提示 + 只引导设置页，不调用 runTask、不伪造结果", async () => {
    state.routeAvailability.mockResolvedValueOnce("not_configured");
    const body = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-nomodel" });
    expect(body.ok).toBe(false);
    expect(body.code).toBe(4);
    expect(body.error).toBe("请先配置「角色对话」模型");
    expect((body as GenerateResponse & { data?: { reason?: string } }).data?.reason).toBe("not_configured");
    expect(state.runTask).toHaveBeenCalledTimes(0);
    expect(await mainDb.select().from(npcCard)).toHaveLength(1);
  });

  it("配置读取/解密异常：稳定提示 + 可重试，不误报未配置、不调用 runTask", async () => {
    state.routeAvailability.mockResolvedValueOnce("config_error");
    const body = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-config-broken" });
    expect(body.ok).toBe(false);
    expect(body.code).toBe(4);
    expect(body.error).toBe("模型配置暂不可用，请稍后重试或检查设置");
    expect((body as GenerateResponse & { data?: { reason?: string } }).data?.reason).toBe("config_unavailable");
    expect(body.error).not.toContain("未配置");
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });

  it("服务商错误带敏感占位：只返回稳定提示，不透传响应正文/异常，可重试", async () => {
    state.runTask.mockRejectedValueOnce(
      new ModelUnavailableError('HTTP 500：{"error":"provider-body sk-live-SECRET endpooint https://secret.example"}'),
    );
    const body = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-leak" });
    expect(body.ok).toBe(false);
    expect(body.code).toBe(4);
    expect(body.error).toBe("模型调用失败，请稍后重试");
    expect(JSON.stringify(body)).not.toContain("sk-live-SECRET");
    expect(JSON.stringify(body)).not.toContain("secret.example");
    expect(JSON.stringify(body)).not.toContain("HTTP 500");
    expect((body as GenerateResponse & { data?: { reason?: string } }).data?.reason).toBe("model_failed");
    // 失败清理后同键重试可再调模型（输入保留由前端负责，服务端不写卡）。
    state.runTask.mockResolvedValueOnce({
      text: '{"persona":"p","conduct":"c"}',
      model: "fake",
      inputTokens: 1,
      outputTokens: 1,
      ms: 1,
      fallback: false,
      providerName: "fake",
    });
    const retried = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-leak" });
    expect(retried.ok).toBe(true);
  });

  it("模型返回非法 JSON/多余字段/超长：返回可重试错误，不回填半份结果", async () => {
    for (const text of [
      "不是 JSON",
      '{"persona":"p","conduct":"c","voice":"v"}',
      JSON.stringify({ persona: "字".repeat(PERSONA_LIMITS.persona + 1), conduct: "c" }),
    ]) {
      state.runTask.mockResolvedValueOnce({
        text,
        model: "fake",
        inputTokens: 1,
        outputTokens: 1,
        ms: 1,
        fallback: false,
        providerName: "fake",
      });
      const body = await callPost(saveA, { brief: "外柔内刚" }, { key: `d6-bad-${text.length}` });
      expect(body.ok).toBe(false);
      expect(body.code).toBe(4);
      expect((body as GenerateResponse & { data?: { reason?: string } }).data?.reason).toBe("invalid_output");
      expect(body.error).not.toContain(text.slice(0, 10));
    }
    expect(await mainDb.select().from(npcCard)).toHaveLength(1);
  });
});

describe("幂等：同键回放、改载荷 409、并发只一次", () => {
  it("同键同载荷只生成一次并回放；同键改 brief 返回 409", async () => {
    const first = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-idem" });
    expect(first.ok).toBe(true);
    expect(first.data!.replayed).toBe(false);

    const replay = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-idem" });
    expect(replay.ok).toBe(true);
    expect(replay.data!.replayed).toBe(true);
    expect(replay.data!.persona).toBe(first.data!.persona);
    expect(state.runTask).toHaveBeenCalledTimes(1);

    const conflict = await callPost(saveA, { brief: "改成另一句" }, { key: "d6-idem", status: 409 });
    expect(conflict.ok).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("同键在途返回 409；并发只发起一次模型调用", async () => {
    let resolveRun!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveRun = resolve;
    });
    state.runTask.mockReturnValueOnce(pending);

    const firstPromise = callPost(saveA, { brief: "外柔内刚" }, { key: "d6-pending" });
    // 等第一条走到模型调用（占位已存在）。
    for (let i = 0; i < 50 && state.runTask.mock.calls.length === 0; i += 1) {
      await Promise.resolve();
    }
    const second = await callPost(saveA, { brief: "外柔内刚" }, { key: "d6-pending", status: 409 });
    expect(second.ok).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(1);

    resolveRun({
      text: '{"persona":"p","conduct":"c"}',
      model: "fake",
      inputTokens: 1,
      outputTokens: 1,
      ms: 1,
      fallback: false,
      providerName: "fake",
    });
    const first = await firstPromise;
    expect(first.ok).toBe(true);
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("不同人物/存档同原始键不串结果", async () => {
    const a = await callPost(saveA, { brief: "顾惜珠的草稿" }, { key: "same-raw" });
    const b = await callPost(saveA, { brief: "秦惊鸿的草稿" }, { key: "same-raw", characterId: "秦惊鸿" });
    const c = await callPost(saveB, { brief: "顾惜珠的草稿" }, { key: "same-raw" });
    for (const body of [a, b, c]) {
      expect(body.ok).toBe(true);
      expect(body.data!.replayed).toBe(false);
    }
    expect(state.runTask).toHaveBeenCalledTimes(3);
  });
});


/**
 * D⑥‴：手动编辑与生成入口使用**不同**的人物解析。
 * 手动 GET/PUT/DELETE 的旧档无名册分支保留 master 的合法姓名行为、不依赖引擎；
 * 生成入口（`resolvePersonaTargetForGeneration`）只认权威默认名册/本档 roster_gone。
 * 测试使用真实旧档 world 字节 + 真实路由/解析器，仅 mock 引擎元数据传输。
 */
async function makeLegacySave(userId: string, name: string, rosterGone?: string[]): Promise<string> {
  const [row] = await mainDb.insert(save).values({ userId, name, rulesVersion: "test" }).returning();
  const world = Buffer.from(
    JSON.stringify({
      turn: 3,
      date: "嘉靖元年三月中旬",
      ...(rosterGone ? { roster_gone: rosterGone } : {}),
    }),
    "utf8",
  );
  await mainDb.insert(saveFile).values({
    saveId: row!.id,
    path: "world.json",
    content: world,
    size: world.byteLength,
    sha256: "legacy-world-sha",
  });
  return row!.id;
}

describe("R1：旧档（无 org_ext/roster）按权威默认名册校验人物", () => {
  it("真实默认名册人物可生成；不存在人物 404 且模型调用为 0", async () => {
    const legacySave = await makeLegacySave(userA, "真实旧档");
    state.runTask.mockClear();

    const ok = await callPost(legacySave, { brief: "外柔内刚" }, { key: "legacy-real" });
    expect(ok.ok).toBe(true);
    expect(state.runTask).toHaveBeenCalledTimes(1);
    expect((state.runTask.mock.calls[0]![0] as { user: string }).user).toContain("顾惜珠");

    state.runTask.mockClear();
    const missing = await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { characterId: "不存在的人物", key: "legacy-missing", status: 404 },
    );
    expect(missing.ok).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });

  it("默认名册之外、但非空的姓名同样 404（不能靠任意姓名发起模型调用）", async () => {
    const legacySave = await makeLegacySave(userA, "名册外旧档");
    state.fetchEngineMeta.mockResolvedValueOnce({
      rosterDefaults: [{ name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "钱粮" }],
      roster: { 顾惜珠: "户部" },
    });
    state.runTask.mockClear();
    await callPost(legacySave, { brief: "外柔内刚" }, { characterId: "秦惊鸿", key: "legacy-outside", status: 404 });
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });

  it("跨用户旧档 404 且模型调用为 0", async () => {
    const legacySave = await makeLegacySave(userA, "跨用户旧档");
    state.userId = userB;
    state.runTask.mockClear();
    await callPost(legacySave, { brief: "外柔内刚" }, { key: "legacy-cross", status: 404 });
    expect(state.runTask).toHaveBeenCalledTimes(0);
    state.userId = userA;
  });

  it("手动的旧档解析保留 master 合法姓名行为；生成的严格解析只认权威名册", async () => {
    const legacySave = await makeLegacySave(userA, "解析器旧档");
    // 手动：旧档无名册允许合法姓名（不依赖引擎、不需要在默认名册里）。
    expect(await resolvePersonaTarget(legacySave, userA, "任意合法姓名", mainDb)).toEqual({
      name: "任意合法姓名",
      stableId: null,
    });
    expect(await resolvePersonaTarget(legacySave, userA, "顾惜珠", mainDb)).toEqual({
      name: "顾惜珠",
      stableId: null,
    });
    expect(await resolvePersonaTarget(legacySave, userB, "顾惜珠", mainDb)).toBeNull();
    // 生成：严格解析，只认默认名册。
    expect(await resolvePersonaTargetForGeneration(legacySave, userA, "顾惜珠", mainDb)).toEqual({
      name: "顾惜珠",
      stableId: null,
    });
    expect(await resolvePersonaTargetForGeneration(legacySave, userA, "不存在的人物", mainDb)).toBeNull();
    expect(await resolvePersonaTargetForGeneration(legacySave, userB, "顾惜珠", mainDb)).toBeNull();
  });
});


/**
 * D⑥″ R1/R2：元数据故障 / 恢复 / 历史人物（roster_gone）/ 既有手动人设
 * GET/PUT/DELETE 的真实路由回归。
 */
describe("R1/R2：引擎元数据故障、恢复与历史人物入口", () => {
  it("元数据故障：真实人物返回 503（不是 404），不调模型，不泄露内部错误；恢复后可生成", async () => {
    const legacySave = await makeLegacySave(userA, "元数据故障旧档");
    state.runTask.mockClear();
    state.fetchEngineMeta.mockRejectedValueOnce(new Error("engine meta network down sk-live-SECRET"));

    const failed = await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { key: "legacy-meta-down", status: 503 },
    );
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe("人设服务暂不可用，请稍后重试");
    expect(JSON.stringify(failed)).not.toContain("sk-live-SECRET");
    expect(JSON.stringify(failed)).not.toContain("engine meta");
    expect((failed as GenerateResponse & { data?: { reason?: string } }).data?.reason).toBe("service_unavailable");
    expect(state.runTask).toHaveBeenCalledTimes(0);

    // 恢复：同一旧档、真实默认人物
    const recovered = await callPost(legacySave, { brief: "外柔内刚" }, { key: "legacy-meta-back" });
    expect(recovered.ok).toBe(true);
    expect(state.runTask).toHaveBeenCalledTimes(1);
  });

  it("元数据故障不破坏手动 GET/PUT/DELETE：三个方法仍成功且不依赖引擎", async () => {
    const legacySave = await makeLegacySave(userA, "手动人设旧档");
    state.fetchEngineMeta.mockClear();
    state.fetchEngineMeta.mockRejectedValue(new Error("meta down"));

    const before = await callPersona("GET", legacySave);
    expect(before.body.data?.customized).toBe(false);
    const saved = await callPersona("PUT", legacySave, {
      body: { persona: "故障期间手动保存的人设", expectedUpdatedAt: before.body.data?.updatedAt ?? null },
    });
    expect(saved.body.data?.customized).toBe(true);
    expect(saved.body.data?.persona).toBe("故障期间手动保存的人设");
    const got = await callPersona("GET", legacySave);
    expect(got.body.data?.customized).toBe(true);
    const reset = await callPersona("DELETE", legacySave);
    expect(reset.body.data?.customized).toBe(false);
    // 手动解析完全不取引擎元数据。
    expect(state.fetchEngineMeta).toHaveBeenCalledTimes(0);
  });

  it("默认名册外的历史人物（roster_gone）仍可生成与手改；无关姓名仍 404", async () => {
    const legacySave = await makeLegacySave(userA, "历史人物旧档", ["旧去职"]);
    state.runTask.mockClear();

    const generated = await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { characterId: "旧去职", key: "legacy-gone-generate" },
    );
    expect(generated.ok).toBe(true);
    expect(state.runTask).toHaveBeenCalledTimes(1);
    expect((state.runTask.mock.calls[0]![0] as { user: string }).user).toContain("旧去职");

    state.runTask.mockClear();
    await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { characterId: "无关姓名", key: "legacy-unrelated", status: 404 },
    );
    expect(state.runTask).toHaveBeenCalledTimes(0);

    // 既有手动人设入口也能读写历史人物。
    const saved = await callPersona("PUT", legacySave, {
      characterId: "旧去职",
      body: { persona: "历史人物的人设", expectedUpdatedAt: null },
    });
    expect(saved.body.data?.persona).toBe("历史人物的人设");
    const got = await callPersona("GET", legacySave, { characterId: "旧去职" });
    expect(got.body.data?.customized).toBe(true);
    const reset = await callPersona("DELETE", legacySave, { characterId: "旧去职" });
    expect(reset.body.data?.customized).toBe(false);
  });

  it("有 roster 的旧档同样保留 roster_gone 历史人物；未列出的姓名拒绝", async () => {
    const [row] = await mainDb
      .insert(save)
      .values({ userId: userA, name: "有 roster 的旧档", rulesVersion: "test" })
      .returning();
    const world = Buffer.from(
      JSON.stringify({
        turn: 3,
        date: "嘉靖元年三月中旬",
        roster: [{ name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "钱粮", since: 0 }],
        roster_gone: ["旧去职"],
      }),
      "utf8",
    );
    await mainDb.insert(saveFile).values({
      saveId: row!.id,
      path: "world.json",
      content: world,
      size: world.byteLength,
      sha256: "legacy-roster-sha",
    });
    // 生成入口：显式 roster 姓名 ∪ roster_gone 历史人物。
    expect(await resolvePersonaTargetForGeneration(row!.id, userA, "旧去职", mainDb)).toEqual({
      name: "旧去职",
      stableId: null,
    });
    expect(await resolvePersonaTargetForGeneration(row!.id, userA, "顾惜珠", mainDb)).toEqual({
      name: "顾惜珠",
      stableId: null,
    });
    expect(await resolvePersonaTargetForGeneration(row!.id, userA, "无关姓名", mainDb)).toBeNull();
    // 手动入口：显式 roster 规则保持 master 行为（只认 roster 姓名）。
    expect(await resolvePersonaTarget(row!.id, userA, "顾惜珠", mainDb)).toEqual({
      name: "顾惜珠",
      stableId: null,
    });
    expect(await resolvePersonaTarget(row!.id, userA, "旧去职", mainDb)).toBeNull();
    expect(await resolvePersonaTarget(row!.id, userA, "无关姓名", mainDb)).toBeNull();
  });

  it("跨用户旧档即使元数据故障也返回 404（归属优先），不调用模型", async () => {
    const legacySave = await makeLegacySave(userA, "跨用户元数据旧档");
    state.userId = userB;
    state.runTask.mockClear();
    state.fetchEngineMeta.mockRejectedValueOnce(new Error("meta down"));
    const body = await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { key: "legacy-cross-meta", status: 404 },
    );
    expect(body.ok).toBe(false);
    expect(state.runTask).toHaveBeenCalledTimes(0);
    state.userId = userA;
  });
});


describe("D⑥‴：手动写过的假名卡不能成为生成认可的人物证据", () => {
  it("先手动 PUT 假名（旧档合法姓名）写入 npc_card，再生成同假名仍 404 且模型调用 0", async () => {
    const legacySave = await makeLegacySave(userA, "假名证据旧档");
    const before = await callPersona("GET", legacySave, { characterId: "假名甲" });
    const saved = await callPersona("PUT", legacySave, {
      characterId: "假名甲",
      body: { persona: "手动写入的假名人设", expectedUpdatedAt: before.body.data?.updatedAt ?? null },
    });
    expect(saved.body.data?.customized).toBe(true);
    const cards = await mainDb.select().from(npcCard);
    expect(cards.some((card) => card.saveId === legacySave && card.name === "假名甲")).toBe(true);

    state.runTask.mockClear();
    await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { characterId: "假名甲", key: "fake-card-generate", status: 404 },
    );
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });

  it("元数据恢复后：真实人物可生成、不存在人物仍 404 且不调模型", async () => {
    const legacySave = await makeLegacySave(userA, "恢复后校验旧档");
    state.runTask.mockClear();
    state.fetchEngineMeta.mockRejectedValueOnce(new Error("meta down"));
    await callPost(legacySave, { brief: "外柔内刚" }, { key: "recover-503", status: 503 });
    expect(state.runTask).toHaveBeenCalledTimes(0);

    const real = await callPost(legacySave, { brief: "外柔内刚" }, { key: "recover-real" });
    expect(real.ok).toBe(true);
    expect(state.runTask).toHaveBeenCalledTimes(1);

    state.runTask.mockClear();
    await callPost(
      legacySave,
      { brief: "外柔内刚" },
      { characterId: "不存在的人物", key: "recover-missing", status: 404 },
    );
    expect(state.runTask).toHaveBeenCalledTimes(0);
  });
});
