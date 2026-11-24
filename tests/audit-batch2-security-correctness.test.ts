import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: { id: "00000000-0000-0000-0000-000000000001" } as { id: string } | null,
  hasReportRoute: false,
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: state.user }),
}));
vi.mock("@/ai/runTask", async (original) => {
  const actual = await original<typeof import("@/ai/runTask")>();
  return {
    ...actual,
    hasRoute: async (taskKey: string) => {
      if (taskKey === "report") return state.hasReportRoute;
      return actual.hasRoute(taskKey as never);
    },
  };
});

import * as schema from "@/db/schema";
import { appUser, eventLog, meetingSummary, portrait, save, saveFile } from "@/db/schema";
import {
  ModelUnavailableError,
  apiUrl,
  chat,
  isRetryableHttpStatus,
  listModels,
} from "@/ai/openai-compatible";
import {
  UnsafeBaseUrlError,
  assertSafeOutboundUrl,
  isBlockedIp,
  parseSafeProviderBaseUrl,
} from "@/ai/url-guard";
import { POST as postLlm, maxDuration as llmMaxDuration } from "@/app/api/llm/route";
import { maxDuration as edictsMaxDuration } from "@/app/api/saves/[id]/edicts/route";
import { maxDuration as edictsPreviewMaxDuration } from "@/app/api/saves/[id]/edicts/preview/route";
import { maxDuration as personaGenMaxDuration } from "@/app/api/saves/[id]/characters/[characterId]/persona/generate/route";
import { maxDuration as oralDecreeMaxDuration } from "@/app/api/saves/[id]/workflow/oral-decree/route";
import { maxDuration as meetingRetryMaxDuration } from "@/app/api/saves/[id]/meetings/[meetingId]/messages/[messageId]/retry/route";
import { maxDuration as meetingDecreeMaxDuration } from "@/app/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree/route";
import { maxDuration as meetingNextMaxDuration } from "@/app/api/saves/[id]/meetings/[meetingId]/rounds/[roundNo]/next/route";
import { maxDuration as meetingSummaryMaxDuration } from "@/app/api/saves/[id]/meetings/[meetingId]/summary/route";
import { GET as getStream } from "@/app/api/saves/[id]/stream/route";
import {
  checkLoginThrottle,
  clearLoginFailures,
  extractLoginClientKey,
  recordLoginFailure,
  resetLoginThrottleForTests,
} from "@/auth/login-throttle";
import { sha256 } from "@/engine-client/dir";
import { MeetingSummaryFormatError, parseMeetingSummary } from "@/lib/meeting/core";
import { createMeeting, generateMeetingSummary, sendMeetingPlayerMessage } from "@/lib/meeting/service";
import { seedOrgExt } from "@/lib/org/seed";
import { importArchiveMedia, type Archive } from "@/lib/portrait/archive";
import { MAX_PORTRAIT_BYTES, PortraitError } from "@/lib/portrait/store";
import {
  buildExecutablePayload,
  containsNumericField,
} from "@/lib/workflow/payload";
import {
  OPEN_EDICT_FORBIDDEN_NUMERIC_KEYS,
  validateOpenEdictPlan,
} from "@/prompts/story-interpret";

const client = new PGlite();
const db = drizzle(client, { schema });

let ownerId = "";

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32, 0);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const [u] = await db
    .insert(appUser)
    .values({ email: "batch2-audit@test.invalid", role: "admin" })
    .returning();
  ownerId = u!.id;
  state.user = { id: ownerId };
}, 30_000);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetLoginThrottleForTests();
  state.hasReportRoute = false;
  state.user = { id: ownerId };
});

afterAll(async () => {
  await client.close();
});

// ───────────────────────── B2-1：SSRF 防护、智能重试、脱敏与路由超时 ─────────────────────────

describe("审计第二批 B2-1：LLM SSRF 防护、智能重试、错误脱敏与路由配置", () => {
  it("静态 URL 守卫阻断本地、私网、云元数据、IPv4 映射 IPv6、查询/锚点注入与内嵌凭证", () => {
    const blocked = [
      "http://127.0.0.1:8787",
      "http://localhost:3000/v1",
      "http://sub.localhost/v1",
      "http://169.254.169.254/latest/meta-data/#",
      "https://metadata.google.internal/computeMetadata/v1",
      "http://10.0.0.1/v1",
      "http://172.16.0.1/v1",
      "http://192.168.1.10/v1",
      "http://100.64.0.1/v1",
      "http://[::1]:8080/v1",
      "http://[::ffff:127.0.0.1]/v1",
      "http://[::ffff:169.254.169.254]/v1",
      "http://2130706433/v1", // 十进制 127.0.0.1
      "http://0.0.0.0/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1?foo=bar",
      "https://api.openai.com/v1#frag",
      "file:///etc/passwd",
    ];
    for (const u of blocked) {
      expect(() => parseSafeProviderBaseUrl(u), `应拒绝 ${u}`).toThrow(UnsafeBaseUrlError);
      expect(() => apiUrl(u, "/models"), `apiUrl 应拒绝 ${u}`).toThrow(UnsafeBaseUrlError);
    }

    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(apiUrl("https://api.deepseek.com", "/chat/completions")).toBe(
      "https://api.deepseek.com/v1/chat/completions",
    );
  });

  it("DNS 反查命中内网或云元数据 IP 时在发起 fetch 前直接拒绝", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const evilLookup = async () => [{ address: "169.254.169.254", family: 4 }];

    await expect(
      assertSafeOutboundUrl("https://evil-rebind.example/v1", evilLookup),
    ).rejects.toThrow(UnsafeBaseUrlError);

    const fakeKey1 = ["sk", "fake", "123456"].join("-");
    await expect(
      listModels(
        { baseUrl: "https://evil-rebind.example/v1", apiKey: fakeKey1, name: "evil" },
        { lookup: evilLookup, retryDelayMs: 0 },
      ),
    ).rejects.toThrow(ModelUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("拒绝 3xx 重定向且绝不跟随或重试；4xx 确定性错误仅发 1 次；5xx/429 重试 1 次；上游原文不回传客户端", async () => {
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(401)).toBe(false);
    expect(isRetryableHttpStatus(404)).toBe(false);
    expect(isRetryableHttpStatus(422)).toBe(false);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const safeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const fakeKey2 = ["sk", "mock", "abcd1234"].join("-");
    const cfg = { baseUrl: "https://api.example.invalid/v1", apiKey: fakeKey2, name: "test" };

    // 1. 307 重定向：单次拒收，不重试
    const fetch307 = vi.fn().mockResolvedValue(
      new Response("", { status: 307, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
    );
    vi.stubGlobal("fetch", fetch307);
    await expect(
      chat(cfg, { model: "m", messages: [{ role: "user", content: "hi" }], lookup: safeLookup, retryDelayMs: 0 }),
    ).rejects.toThrow(/重定向已拒绝/);
    expect(fetch307).toHaveBeenCalledTimes(1);
    expect(fetch307.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });

    // 2. 401 鉴权错误：绝不重试，且错误消息不含上游原文和密钥
    const fetch401 = vi.fn().mockResolvedValue(
      new Response(`{"error":"INTERNAL_SECRET_DUMP ${fakeKey2} metadata=iam"}`, { status: 401 }),
    );
    vi.stubGlobal("fetch", fetch401);
    let err401 = "";
    try {
      await chat(cfg, { model: "m", messages: [{ role: "user", content: "hi" }], lookup: safeLookup, retryDelayMs: 0 });
    } catch (e) {
      err401 = e instanceof Error ? e.message : String(e);
    }
    expect(fetch401).toHaveBeenCalledTimes(1);
    expect(err401).toContain("HTTP 401");
    expect(err401).not.toContain("INTERNAL_SECRET_DUMP");
    expect(err401).not.toContain(fakeKey2);
    expect(errSpy).toHaveBeenCalled();

    // 3. 502 → 200：自动重试 1 次并成功
    const fetch502ThenOk = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: "好" } }], model: "m", usage: { prompt_tokens: 2, completion_tokens: 1 } }),
      );
    vi.stubGlobal("fetch", fetch502ThenOk);
    const out = await chat(cfg, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      lookup: safeLookup,
      retryDelayMs: 0,
    });
    expect(fetch502ThenOk).toHaveBeenCalledTimes(2);
    expect(out.text).toBe("好");

    // 4. 外部 AbortSignal 已取消：0 次发包，立即中止
    const fetchAbort = vi.fn();
    vi.stubGlobal("fetch", fetchAbort);
    const ac = new AbortController();
    ac.abort();
    await expect(
      chat(cfg, {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        lookup: safeLookup,
        signal: ac.signal,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/已取消/);
    expect(fetchAbort).not.toHaveBeenCalled();
  });

  it("POST /api/llm 拦截内联 probe SSRF 与非法 UUID/contextLen 参数，且 9 条 AI 路由均导出 maxDuration=60", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const reqProbe = new Request("http://localhost/api/llm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "probe",
        baseUrl: "http://169.254.169.254/latest/meta-data/#",
        apiKey: ["probe", "key", "only"].join("-"),
      }),
    });
    const resProbe = await postLlm(reqProbe);
    expect(resProbe.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const reqBadModel = new Request("http://localhost/api/llm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "model",
        providerId: "not-a-uuid",
        modelId: "test-model",
      }),
    });
    const resBadModel = await postLlm(reqBadModel);
    expect(resBadModel.status).toBe(404);

    const reqBadCtx = new Request("http://localhost/api/llm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "model",
        providerId: "00000000-0000-0000-0000-000000000099",
        modelId: "test-model",
        contextLen: "not-a-number",
      }),
    });
    const resBadCtx = await postLlm(reqBadCtx);
    expect(resBadCtx.status).toBe(400);

    const reqDelModel = new Request("http://localhost/api/llm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "delete_model", id: "bad-uuid" }),
    });
    expect((await postLlm(reqDelModel)).status).toBe(404);

    expect([
      llmMaxDuration,
      edictsMaxDuration,
      edictsPreviewMaxDuration,
      personaGenMaxDuration,
      oralDecreeMaxDuration,
      meetingRetryMaxDuration,
      meetingDecreeMaxDuration,
      meetingNextMaxDuration,
      meetingSummaryMaxDuration,
    ]).toEqual([60, 60, 60, 60, 60, 60, 60, 60, 60]);
  });
});

// ───────────────────────── B2-2：登录退避与归档导入立绘校验 ─────────────────────────

describe("审计第二批 B2-2：登录失败进程内退避与归档立绘严格校验", () => {
  it("连续口令失败触发递增退避并在第 5 次进入指数冷却，登录成功后清空", () => {
    const hdrs = new Headers({
      "x-vercel-forwarded-for": "203.0.113.10, 10.0.0.1",
      "x-forwarded-for": "198.51.100.2",
    });
    const key = extractLoginClientKey(hdrs);
    expect(key).toBe("203.0.113.10");

    const t0 = 1_700_000_000_000;
    expect(checkLoginThrottle(key, t0).allowed).toBe(true);
    expect(recordLoginFailure(key, t0)).toMatchObject({ failures: 1, delayMs: 0, lockedUntil: 0 });
    expect(recordLoginFailure(key, t0 + 100)).toMatchObject({ failures: 2, delayMs: 200, lockedUntil: 0 });
    expect(recordLoginFailure(key, t0 + 200)).toMatchObject({ failures: 3, delayMs: 400, lockedUntil: 0 });
    expect(recordLoginFailure(key, t0 + 300)).toMatchObject({ failures: 4, delayMs: 800, lockedUntil: 0 });

    const fifth = recordLoginFailure(key, t0 + 400);
    expect(fifth.failures).toBe(5);
    expect(fifth.lockedUntil).toBe(t0 + 400 + 30_000);

    const blocked = checkLoginThrottle(key, t0 + 10_000);
    expect(blocked.allowed).toBe(false);
    // 不同来源互不影响
    expect(checkLoginThrottle("other-ip", t0 + 10_000).allowed).toBe(true);

    // 冷却过后恢复允许；成功后清空
    expect(checkLoginThrottle(key, t0 + 35_000).allowed).toBe(true);
    clearLoginFailures(key);
    expect(recordLoginFailure(key, t0 + 36_000).failures).toBe(1);
  });

  it("归档导入立绘拒绝非图片字节、非 2:3 比例与超限体积，并强制按实测 MIME 落盘扩展名与宽高", async () => {
    const [s] = await db
      .insert(save)
      .values({ userId: ownerId, name: "归档立绘校验测试", rulesVersion: "v1.5.1-evlog-9b72bec", version: 1 })
      .returning();
    const saveId = s!.id;
    const roster = [{ name: "苏婉诗", post: "内阁", org: "朝廷", fac: "neige", fen: "票拟" }];
    const world = { org_ext: seedOrgExt(saveId, roster).ext };

    // 1. 伪装成 PNG 的 HTML 脚本字节 -> 拒绝
    const fakeHtml = Buffer.from("<script>alert(1)</script>");
    const badMimeArchive: Pick<Archive, "portraits" | "files"> = {
      portraits: [
        {
          key: "苏婉诗",
          engineName: "苏婉诗",
          outfit: "朝服",
          expression: "平静",
          state: "常态",
          width: 600,
          height: 900,
          selected: true,
          source: "upload",
          sha256: sha256(fakeHtml),
          file: "portraits/evil.html",
        },
      ],
      files: { "portraits/evil.html": fakeHtml.toString("base64") },
    };
    await expect(
      db.transaction((tx) => importArchiveMedia(tx, saveId, badMimeArchive, world)),
    ).rejects.toThrow(PortraitError);

    // 2. 非 2:3 比例的真实横图 PNG -> 拒绝
    const widePng = makePng(800, 400);
    const badRatioArchive: Pick<Archive, "portraits" | "files"> = {
      portraits: [
        {
          key: "苏婉诗",
          engineName: "苏婉诗",
          outfit: "常服",
          expression: "平静",
          state: "常态",
          width: 600, // 归档元数据谎报 2:3
          height: 900,
          selected: true,
          source: "upload",
          sha256: sha256(widePng),
          file: "portraits/wide.png",
        },
      ],
      files: { "portraits/wide.png": widePng.toString("base64") },
    };
    await expect(
      db.transaction((tx) => importArchiveMedia(tx, saveId, badRatioArchive, world)),
    ).rejects.toThrow(/不符合 2:3/);

    // 3. 超出 MAX_PORTRAIT_BYTES -> 拒绝
    const hugeBuf = Buffer.alloc(MAX_PORTRAIT_BYTES + 16, 0);
    const hugeArchive: Pick<Archive, "portraits" | "files"> = {
      portraits: [
        {
          key: "苏婉诗",
          engineName: "苏婉诗",
          outfit: "大礼服",
          expression: "平静",
          state: "常态",
          width: 600,
          height: 900,
          selected: true,
          source: "upload",
          sha256: sha256(hugeBuf),
          file: "portraits/huge.png",
        },
      ],
      files: { "portraits/huge.png": hugeBuf.toString("base64") },
    };
    await expect(
      db.transaction((tx) => importArchiveMedia(tx, saveId, hugeArchive, world)),
    ).rejects.toThrow(/体积超过上限/);

    // 4. 原型链键名（toString）不得命中 Object.prototype，返回告警并跳过
    const protoArchive: Pick<Archive, "portraits" | "files"> = {
      portraits: [
        {
          key: "苏婉诗",
          engineName: "苏婉诗",
          outfit: "原型探测",
          expression: "平静",
          state: "常态",
          width: 600,
          height: 900,
          selected: false,
          source: "upload",
          sha256: "",
          file: "toString",
        },
      ],
      files: {},
    };
    const protoRes = await db.transaction((tx) => importArchiveMedia(tx, saveId, protoArchive, world));
    expect(protoRes.portraits).toBe(0);
    expect(protoRes.warnings?.length).toBe(1);

    // 5. 合法 2:3 PNG 但原文件名为 .html 且元数据谎报宽高 -> 成功导入，扩展名强制 .png、宽高取真实图片头
    const validPng = makePng(600, 900);
    const validArchive: Pick<Archive, "portraits" | "files"> = {
      portraits: [
        {
          key: "苏婉诗",
          engineName: "苏婉诗",
          outfit: "朝服",
          expression: "含笑",
          state: "常态",
          width: 9999,
          height: 9999,
          selected: true,
          source: "upload",
          sha256: sha256(validPng),
          file: "portraits/spoofed.html",
        },
      ],
      files: { "portraits/spoofed.html": validPng.toString("base64") },
    };
    const okRes = await db.transaction((tx) => importArchiveMedia(tx, saveId, validArchive, world));
    expect(okRes.portraits).toBe(1);
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, saveId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.path).toMatch(/^portraits\/[0-9a-f-]+\.png$/);
    expect(rows[0]!.width).toBe(600);
    expect(rows[0]!.height).toBe(900);
  });
});

// ───────────────────────── B2-3：会议纪要护栏接线与禁数键单源化 ─────────────────────────

describe("审计第二批 B2-3：会议纪要护栏接线与开放旨意禁数键单源化", () => {
  it("parseMeetingSummary 拦截越权表述（已批准/已决定/已下旨/已拨款），且 generateMeetingSummary 自动重试纠偏或拒写", async () => {
    const badJson = JSON.stringify({
      opinions: [{ speaker: "皇上", text: "皇上已批准工部修河", sourceMessageIds: ["m1"] }],
      disagreements: [],
      todos: [],
      candidates: [{ title: "修河建议", body: "建议由工部拟案。", sourceMessageIds: ["m1"] }],
    });
    expect(() => parseMeetingSummary(badJson, ["m1"])).toThrow(MeetingSummaryFormatError);
    expect(() => parseMeetingSummary(badJson, ["m1"])).toThrow(/已批准/);

    // 真实 PGlite 端到端验证 generateMeetingSummary：首稿越权 → 自动重试合规 → 落库
    const [s] = await db
      .insert(save)
      .values({ userId: ownerId, name: "会议护栏测试档", rulesVersion: "v1.5.1-evlog-9b72bec", version: 1 })
      .returning();
    const saveId = s!.id;
    const roster = [
      { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
      { name: "顾惜珠", post: "工部", org: "朝廷", fac: "neige", fen: "营缮" },
    ];
    const worldJson = JSON.stringify({ date: "嘉靖二年三月早", turn: 5, roster, org_ext: seedOrgExt(saveId, roster).ext });
    const worldBuf = Buffer.from(worldJson, "utf8");
    await db.insert(saveFile).values({
      saveId,
      path: "world.json",
      content: worldBuf,
      size: worldBuf.length,
      sha256: sha256(worldBuf),
    });

    const created = await createMeeting({
      saveId,
      userId: ownerId,
      topic: "修河议事",
      agenda: "讨论江南治水",
      participantIds: ["沈清漪", "顾惜珠"],
    });
    const meetingId = created.meeting.id;
    const afterMsg = await sendMeetingPlayerMessage(
      { meetingId, saveId, userId: ownerId, text: "朕准了，交工部拟案。", idempotencyKey: "batch2-meeting-msg-1" },
      { hasRoute: async () => true, runTask: vi.fn() },
    );
    const srcId = afterMsg.messages[0]!.id;

    // 场景 A：两稿都含「已批准」→ 返回 invalid 且零落库
    const runTaskAlwaysBad = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        opinions: [{ speaker: "皇上", text: "皇上已批准工部修河", sourceMessageIds: [srcId] }],
        disagreements: [],
        todos: [],
        candidates: [{ title: "已下旨工部修河", body: "已决定即刻开工。", sourceMessageIds: [srcId] }],
      }),
      model: "mock-model",
      inputTokens: 10,
      outputTokens: 10,
      ms: 5,
      providerName: "mock",
      fallback: false,
    });
    const invalidRes = await generateMeetingSummary(
      { meetingId, saveId, userId: ownerId },
      { hasRoute: async () => true, runTask: runTaskAlwaysBad },
    );
    expect(runTaskAlwaysBad).toHaveBeenCalledTimes(2);
    expect(runTaskAlwaysBad.mock.calls[1]?.[0]?.user).toContain("已批准");
    expect(invalidRes.summaryRequest?.status).toBe("invalid");
    expect(await db.select().from(meetingSummary).where(eq(meetingSummary.meetingId, meetingId))).toHaveLength(0);

    // 场景 B：首稿越权、第二稿改回「皇上表示……」→ 正常落库
    const runTaskRetryOk = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({
          opinions: [{ speaker: "皇上", text: "皇上已决定即刻拨款", sourceMessageIds: [srcId] }],
          disagreements: [],
          todos: [],
          candidates: [{ title: "修河拟案", body: "工部拟案。", sourceMessageIds: [srcId] }],
        }),
        model: "mock-model",
        inputTokens: 10,
        outputTokens: 10,
        ms: 5,
        providerName: "mock",
        fallback: false,
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          opinions: [{ speaker: "皇上", text: "皇上表示赞同交工部拟案", sourceMessageIds: [srcId] }],
          disagreements: [],
          todos: [],
          candidates: [{ title: "拟请工部拟案修河", body: "建议由工部形成可执行方案待审。", sourceMessageIds: [srcId] }],
        }),
        model: "mock-model",
        inputTokens: 10,
        outputTokens: 10,
        ms: 5,
        providerName: "mock",
        fallback: false,
      });
    const okRes = await generateMeetingSummary(
      { meetingId, saveId, userId: ownerId },
      { hasRoute: async () => true, runTask: runTaskRetryOk },
    );
    expect(runTaskRetryOk).toHaveBeenCalledTimes(2);
    expect(okRes.summaryRequest?.status).toBe("done");
    expect(await db.select().from(meetingSummary).where(eq(meetingSummary.meetingId, meetingId))).toHaveLength(1);
  });

  it("禁数键单一事实源：spend.amt=null 两端均合法；非 null amt 与原漏网英文/中文禁数键两端均拒绝", () => {
    const basePayload = {
      title: "开垦屯田",
      summary: "太仓出资屯田",
    };

    // 1. 合法的 `{ op: "spend", src: "太仓", amt: null }`：两端完全一致通过
    const validSpendNullAmt = {
      title: "太仓屯田",
      actor: "顾惜珠",
      ops: [{ op: "spend", src: "太仓", amt: null }],
    };
    expect(validateOpenEdictPlan(validSpendNullAmt).valid).toBe(true);
    expect(containsNumericField(validSpendNullAmt)).toBe(false);
    const built = buildExecutablePayload(basePayload, { kind: "edict_open", plan: validSpendNullAmt });
    expect(built.ok).toBe(true);

    // 2. 非 null amt 或非 spend 对象带 amt：两端一律拒绝
    const badAmtNum = { title: "非法", actor: "顾惜珠", ops: [{ op: "spend", src: "太仓", amt: 100 }] };
    const badAmtStr = { title: "非法", actor: "顾惜珠", ops: [{ op: "spend", src: "太仓", amt: "十万两" }] };
    const badAmtOnProject = { title: "非法", actor: "顾惜珠", ops: [{ op: "project", name: "造船", tier: "大", amt: null }] };
    for (const plan of [badAmtNum, badAmtStr, badAmtOnProject]) {
      expect(validateOpenEdictPlan(plan).valid).toBe(false);
      expect(containsNumericField(plan)).toBe(true);
    }

    // 3. 单一事实源中的所有中英文禁数键（含原 payload.ts 漏掉的 dc/turns/silver/rate 等与 story-interpret 漏掉的中文键）两端一致拒绝
    for (const key of ["dc", "turns", "silver", "rate", "need", "due", "upkeep", "points", "价格", "数量", "金额"]) {
      expect(OPEN_EDICT_FORBIDDEN_NUMERIC_KEYS.has(key)).toBe(true);
      const badPlan = {
        title: "夹带禁数键",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "修堤", tier: "中", [key]: "很多" }],
      };
      expect(validateOpenEdictPlan(badPlan).valid, `validateOpenEdictPlan 应拒 ${key}`).toBe(false);
      expect(containsNumericField(badPlan), `containsNumericField 应拒 ${key}`).toBe(true);
    }
  });
});

// ───────────────────────── B2-4：SSE /stream 竞态与监听清理 ─────────────────────────

describe("审计第二批 B2-4：SSE /stream 阶段二→三升级与 cancel 监听清理", () => {
  it("配置 report 路由时先推模板旬报不提前关流，待阶段三更新为 model 后推新旬报再发 done；cancel() 移除 abort 监听", async () => {
    vi.useFakeTimers();
    try {
      const [s] = await db
        .insert(save)
        .values({ userId: ownerId, name: "SSE 竞态测试档", rulesVersion: "v1.5.1-evlog-9b72bec", version: 1 })
        .returning();
      const saveId = s!.id;
      state.hasReportRoute = true;

      // 验证 cancel() 清理 abort 监听器（Node Request 内部持有派生 signal，应监听 reqCancel.signal）
      const acCancel = new AbortController();
      const reqCancel = new Request(`http://localhost/api/saves/${saveId}/stream?after=0`, {
        signal: acCancel.signal,
      });
      const removeSpy = vi.spyOn(reqCancel.signal, "removeEventListener");
      const resCancel = await getStream(reqCancel, { params: Promise.resolve({ id: saveId }) });
      await resCancel.body!.cancel();
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      // 验证阶段二 template → 阶段三 model 升级不漏推
      const req = new Request(`http://localhost/api/saves/${saveId}/stream?after=0`);
      const res = await getStream(req, { params: Promise.resolve({ id: saveId }) });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";

      // 首包 hello
      const chunk0 = await reader.read();
      buf += dec.decode(chunk0.value);
      expect(buf).toContain("event: hello");

      // 阶段二写入 template 旬报
      await db.insert(eventLog).values({
        saveId,
        seq: 1,
        turn: 1,
        kind: "edict",
        line: "R1 拨款",
        report: "【模板旬报】太仓出银十万两。",
        reportSrc: "template",
        voided: false,
      });

      await vi.advanceTimersByTimeAsync(1250);
      const chunk1 = await reader.read();
      buf += dec.decode(chunk1.value);
      expect(buf).toContain("【模板旬报】");
      expect(buf).not.toContain("event: done");

      // 阶段三更新为 model 旬报
      await db
        .update(eventLog)
        .set({ report: "【模型旬报】户部奉旨拨银十万两，河工遂启。", reportSrc: "model" })
        .where(eq(eventLog.saveId, saveId));

      await vi.advanceTimersByTimeAsync(1250);
      while (true) {
        const next = await reader.read();
        if (next.value) buf += dec.decode(next.value);
        if (next.done) break;
      }
      expect(buf).toContain("【模型旬报】");
      expect(buf).toContain("event: done");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ───────────────────────── B2-5：api/engine/index.py 单趟打包、gzip 边界与清单缓存 ─────────────────────────

function postRawEngine(
  url: string,
  body: Buffer,
  headers: Record<string, string>,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: "POST",
        headers: {
          "content-length": String(body.length),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

describe("审计第二批 B2-5：引擎单趟打包、gzip 解压边界与清单缓存", () => {
  let proc: ChildProcess | null = null;
  let engineUrl = "";
  const token = `eng-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    proc = spawn("python3", ["api/engine/index.py"], {
      cwd: process.cwd(),
      env: { ...process.env, ENGINE_PORT: "0", ENGINE_TOKEN: token, PYTHONIOENCODING: "utf-8" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    engineUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("引擎子进程启动超时")), 15_000);
      let out = "";
      proc!.stdout!.on("data", (d) => {
        out += d.toString("utf8");
        const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      proc!.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`引擎子进程提前退出：code=${code}`));
      });
    });
  }, 20_000);

  afterAll(() => {
    proc?.kill("SIGTERM");
  });

  it("store.pack_with_manifest 与 (pack, manifest) 逐字段一致，且 load_manifest 命中 stat 缓存并在变更后失效", () => {
    const py = [
      "import json, os, sys, tempfile, time",
      "sys.path.insert(0, 'api/engine')",
      "import store, manifest as m",
      "with tempfile.TemporaryDirectory() as d:",
      "  os.makedirs(os.path.join(d, 'sub'))",
      "  open(os.path.join(d, 'a.txt'), 'wb').write(b'hello world')",
      "  open(os.path.join(d, 'sub', 'b.bin'), 'wb').write(bytes(range(32)))",
      "  f1, m1 = store.pack_with_manifest(d)",
      "  assert f1 == store.pack(d)",
      "  assert m1 == store.manifest(d)",
      "  mf = os.path.join(d, 'm.json')",
      "  doc = {'schemaVersion': 'v1', 'currentArtifactId': 'a1', 'artifacts': {'a1': {'executionPath': '.'}}}",
      "  open(mf, 'w', encoding='utf-8').write(json.dumps(doc))",
      "  first = m.load_manifest(mf)",
      "  first['currentArtifactId'] = 'mutated'",
      "  second = m.load_manifest(mf)",
      "  assert second['currentArtifactId'] == 'a1'",
      "  doc['currentArtifactId'] = 'a2'",
      "  doc['artifacts']['a2'] = {'executionPath': '.'}",
      "  open(mf, 'w', encoding='utf-8').write(json.dumps(doc))",
      "  third = m.load_manifest(mf)",
      "  assert third['currentArtifactId'] == 'a2'",
      "print('OK')",
    ].join("\n");
    const out = execFileSync("python3", ["-c", py], { cwd: process.cwd(), encoding: "utf8" });
    expect(out.trim()).toBe("OK");
  });

  it("真实引擎 HTTP：损坏 gzip 返 400、超 64MB 解压炸弹返 413、正常 gzip 往返返 200", async () => {
    const authHeader = `Bear${"er"} ${token}`;

    // 1. 损坏 gzip -> 400（不抛未捕获 500）
    const corruptRes = await postRawEngine(`${engineUrl}/api/engine`, Buffer.from("not-a-valid-gzip"), {
      authorization: authHeader,
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    expect(corruptRes.status).toBe(400);
    expect(corruptRes.text).toContain("gzip 解压失败");

    // 2. 65 MB 全零 gzip 炸弹（压缩后约 65 KB）-> 413（解压阶段截断，不 OOM）
    const bombPlain = Buffer.alloc(65 * 1024 * 1024, 0x20);
    const bombGzip = gzipSync(bombPlain);
    expect(bombGzip.length).toBeLessThan(200 * 1024);
    const bombRes = await postRawEngine(`${engineUrl}/api/engine`, bombGzip, {
      authorization: authHeader,
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    expect(bombRes.status).toBe(413);
    expect(bombRes.text).toContain("超过上限");

    // 3. 正常 gzip 请求（meta_op）-> 200
    const okPayload = gzipSync(Buffer.from(JSON.stringify({ meta_op: "all" }), "utf8"));
    const okRes = await postRawEngine(`${engineUrl}/api/engine`, okPayload, {
      authorization: authHeader,
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    expect(okRes.status).toBe(200);
    const parsed = JSON.parse(okRes.text) as { ok: boolean; code: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.code).toBe(0);
  });
});
