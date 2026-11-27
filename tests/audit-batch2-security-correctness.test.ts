import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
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
  defaultPinnedConnector,
  isRetryableHttpStatus,
  listModels,
  llmTransport,
  type PinnedHttpRequest,
} from "@/ai/openai-compatible";
import {
  UnsafeBaseUrlError,
  assertSafeOutboundUrl,
  createPinnedLookup,
  isBlockedIp,
  parseSafeProviderBaseUrl,
  resolveSafeOutboundTarget,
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

  it("R1：DNS 命中内网/云元数据、解析失败或空答复时在建连前直接停止出站（listModels 与 chat）", async () => {
    const connectorMock = vi.fn();
    const evilLookup = async () => [{ address: "169.254.169.254", family: 4 }];
    const emptyLookup = async () => [];
    const notFoundLookup = async () => {
      const err = new Error("getaddrinfo ENOTFOUND nope.invalid") as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      throw err;
    };
    const tempFailLookup = async () => {
      const err = new Error("getaddrinfo EAI_AGAIN flaky.invalid") as NodeJS.ErrnoException;
      err.code = "EAI_AGAIN";
      throw err;
    };

    for (const badLookup of [evilLookup, emptyLookup, notFoundLookup, tempFailLookup]) {
      await expect(
        resolveSafeOutboundTarget("https://evil-rebind.example/v1", badLookup),
      ).rejects.toThrow(UnsafeBaseUrlError);
      await expect(
        assertSafeOutboundUrl("https://evil-rebind.example/v1", badLookup),
      ).rejects.toThrow(UnsafeBaseUrlError);

      const fakeKey1 = ["sk", "fake", "123456"].join("-");
      const cfg = { baseUrl: "https://evil-rebind.example/v1", apiKey: fakeKey1, name: "evil" };

      await expect(
        listModels(cfg, { lookup: badLookup, connector: connectorMock, retryDelayMs: 0 }),
      ).rejects.toThrow(ModelUnavailableError);
      await expect(
        chat(cfg, {
          model: "m",
          messages: [{ role: "user", content: "hi" }],
          lookup: badLookup,
          connector: connectorMock,
          retryDelayMs: 0,
        }),
      ).rejects.toThrow(ModelUnavailableError);
    }
    expect(connectorMock).not.toHaveBeenCalled();

    // 直接调用 defaultPinnedConnector 传入私网地址也必须在触发 https.request 前拒绝
    const httpsReqSpy = vi.spyOn(https, "request");
    await expect(
      defaultPinnedConnector({
        url: new URL("https://api.deepseek.com/v1/models"),
        method: "GET",
        headers: {},
        addresses: [{ address: "127.0.0.1", family: 4 }],
        servername: "api.deepseek.com",
        lookup: createPinnedLookup("api.deepseek.com", [{ address: "93.184.216.34", family: 4 }]),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(UnsafeBaseUrlError);
    expect(httpsReqSpy).not.toHaveBeenCalled();
  });

  it("R1 离线传输层：真实 defaultPinnedConnector 绑定已校验地址、保留原主机名 TLS/SNI、拒绝 3xx 且正常请求成功", async () => {
    interface CapturedCall {
      options: https.RequestOptions;
      body: string;
      resDestroy: ReturnType<typeof vi.fn>;
    }
    const calls: CapturedCall[] = [];
    const scriptedResponses: Array<{
      status: number;
      headers?: Record<string, string>;
      body: Buffer | string;
    }> = [];

    vi.spyOn(https, "request").mockImplementation(((opts: unknown) => {
      const options = opts as https.RequestOptions;
      const reqEmitter = new EventEmitter() as unknown as http.ClientRequest;
      const reqChunks: Buffer[] = [];
      const resDestroy = vi.fn();
      const captured: CapturedCall = { options, body: "", resDestroy };
      calls.push(captured);

      reqEmitter.write = ((chunk: Buffer | string) => {
        reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      }) as typeof reqEmitter.write;
      reqEmitter.destroy = (() => reqEmitter) as typeof reqEmitter.destroy;
      reqEmitter.end = (() => {
        captured.body = Buffer.concat(reqChunks).toString("utf8");
        const next = scriptedResponses.shift();
        if (!next) {
          throw new Error("未配置预期离线响应");
        }
        process.nextTick(() => {
          const resEmitter = new EventEmitter() as unknown as http.IncomingMessage;
          resEmitter.statusCode = next.status;
          resEmitter.headers = next.headers ?? {};
          resEmitter.destroy = resDestroy as unknown as typeof resEmitter.destroy;
          reqEmitter.emit("response", resEmitter);
          if (resDestroy.mock.calls.length > 0) return;
          const payload = Buffer.isBuffer(next.body) ? next.body : Buffer.from(next.body, "utf8");
          if (payload.byteLength > 0) {
            resEmitter.emit("data", payload);
          }
          resEmitter.emit("end");
        });
        return reqEmitter;
      }) as typeof reqEmitter.end;
      return reqEmitter;
    }) as typeof https.request);

    async function invokeLookupAll(
      lookup: NonNullable<https.RequestOptions["lookup"]>,
      host: string,
    ): Promise<Array<{ address: string; family: number }>> {
      return new Promise((resolve, reject) => {
        lookup(host, { all: true }, (err, addresses) => {
          if (err) reject(err);
          else resolve(addresses as Array<{ address: string; family: number }>);
        });
      });
    }

    async function invokeLookupOne(
      lookup: NonNullable<https.RequestOptions["lookup"]>,
      host: string,
    ): Promise<{ address: string; family: number }> {
      return new Promise((resolve, reject) => {
        lookup(host, {}, (err, address, family) => {
          if (err) reject(err);
          else resolve({ address: String(address), family: Number(family) });
        });
      });
    }

    const fakeKey = ["sk", "pinned", "1234567890abcdef"].join("-");
    const cfg = { baseUrl: "https://api.deepseek.com", apiKey: fakeKey, name: "deepseek" };

    // 1. 首次 503 + 重试 200（gzip 压缩）：listModels 每次均重新解析并绑定当次地址，保留原主机名 TLS/SNI
    let listLookupSeq = 0;
    const listLookup = vi.fn(async () => {
      listLookupSeq += 1;
      return listLookupSeq === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "93.184.216.35", family: 4 }];
    });
    scriptedResponses.push(
      { status: 503, body: "busy" },
      {
        status: 200,
        headers: { "content-encoding": "gzip", "content-type": "application/json" },
        body: gzipSync(Buffer.from(JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }))),
      },
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const models = await listModels(cfg, { lookup: listLookup, retryDelayMs: 0 });
    expect(models).toEqual(["deepseek-chat", "deepseek-reasoner"]);
    expect(listLookup).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(2);
    expect(errSpy).toHaveBeenCalledTimes(1);

    for (const [idx, expectedIp] of ["93.184.216.34", "93.184.216.35"].entries()) {
      const opts = calls[idx]!.options;
      expect(opts.hostname).toBe("api.deepseek.com");
      expect(opts.servername).toBe("api.deepseek.com");
      expect(opts.rejectUnauthorized).toBe(true);
      expect(opts.agent).toBe(false);
      expect((opts.headers as Record<string, string>).host).toBe("api.deepseek.com");
      expect(await invokeLookupAll(opts.lookup!, "api.deepseek.com")).toEqual([
        { address: expectedIp, family: 4 },
      ]);
      expect(await invokeLookupOne(opts.lookup!, "api.deepseek.com")).toEqual({
        address: expectedIp,
        family: 4,
      });
      await expect(invokeLookupAll(opts.lookup!, "other.attacker.test")).rejects.toThrow(/主机名不匹配/);
    }

    // 2. 首次 503 + 重试 200：chat 每次均重新解析并绑定当次地址
    calls.length = 0;
    let chatLookupSeq = 0;
    const chatLookup = vi.fn(async () => {
      chatLookupSeq += 1;
      return chatLookupSeq === 1
        ? [{ address: "1.1.1.1", family: 4 }]
        : [{ address: "8.8.4.4", family: 4 }];
    });
    scriptedResponses.push(
      { status: 503, body: "try again" },
      {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-chat",
          choices: [{ message: { content: "奏报已成" } }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
      },
    );
    const chatOut = await chat(cfg, {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "拟奏" }],
      lookup: chatLookup,
      retryDelayMs: 0,
    });
    expect(chatOut.text).toBe("奏报已成");
    expect(chatLookup).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(2);
    expect(await invokeLookupAll(calls[0]!.options.lookup!, "api.deepseek.com")).toEqual([
      { address: "1.1.1.1", family: 4 },
    ]);
    expect(await invokeLookupAll(calls[1]!.options.lookup!, "api.deepseek.com")).toEqual([
      { address: "8.8.4.4", family: 4 },
    ]);
    expect(calls[1]!.options.servername).toBe("api.deepseek.com");
    expect(calls[1]!.options.rejectUnauthorized).toBe(true);

    // 3. 重试阶段发生 DNS 重绑定（首包公网 503 → 重试切到 169.254.169.254 或空答复）：必须在第二次建连前阻断
    for (const secondAttempt of [
      async () => [{ address: "169.254.169.254", family: 4 }],
      async () => [],
      async () => {
        const e = new Error("ENOTFOUND") as NodeJS.ErrnoException;
        e.code = "ENOTFOUND";
        throw e;
      },
    ]) {
      for (const mode of ["listModels", "chat"] as const) {
        calls.length = 0;
        let attemptSeq = 0;
        const rebindLookup = vi.fn(async () => {
          attemptSeq += 1;
          if (attemptSeq === 1) return [{ address: "93.184.216.34", family: 4 }];
          return secondAttempt();
        });
        scriptedResponses.push({ status: 503, body: "retry me" });
        const run =
          mode === "listModels"
            ? listModels(cfg, { lookup: rebindLookup, retryDelayMs: 0 })
            : chat(cfg, {
                model: "deepseek-chat",
                messages: [{ role: "user", content: "hi" }],
                lookup: rebindLookup,
                retryDelayMs: 0,
              });
        await expect(run).rejects.toThrow(ModelUnavailableError);
        expect(rebindLookup).toHaveBeenCalledTimes(2);
        // 第二次尝试在建连前被拦截，因此底层 https.request 仅发过第 1 次
        expect(calls).toHaveLength(1);
      }
    }

    // 4. 302/307 重定向：底层立即销毁响应流，绝不跟随、绝不重试
    for (const [mode, code] of [
      ["listModels", 302],
      ["chat", 307],
    ] as const) {
      calls.length = 0;
      const safeLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
      scriptedResponses.push({
        status: code,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
        body: "redirect body",
      });
      const run =
        mode === "listModels"
          ? listModels(cfg, { lookup: safeLookup, retryDelayMs: 0 })
          : chat(cfg, {
              model: "deepseek-chat",
              messages: [{ role: "user", content: "hi" }],
              lookup: safeLookup,
              retryDelayMs: 0,
            });
      await expect(run).rejects.toThrow(/重定向已拒绝/);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.resDestroy).toHaveBeenCalledTimes(1);
    }
  });

  it("R2：上游错误日志仅记安全元数据与 refId，跨 300/400 截断边界及已知值与形态规则重叠边界在 listModels 与 chat 下均零泄漏", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const safeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    // 动态构造合成凭证，避免触发仓库静态密钥扫描
    const knownKey = ["sk", "known", "1234567890abcdef", "9876"].join("-");
    // 合成已知凭证内部嵌有可触发形态规则（sk-... / Bearer ...）的子串，验证前后段均不会残留
    const overlapSkKey = ["vendor", "pfx", "sk", "inner", "1234567890abcdef", "tail9999"].join("-");
    const overlapBearerKey = ["hdr", "Bearer ", "innerTok", "9988776655443322", "end"].join("");
    const shapeOnlySk = ["sk", "shape", "fedcba0987654321", "4321"].join("-");
    const shapeOnlyBearer = ["Bearer ", "tok", "boundary", "9988776655443322"].join("");

    const boundaryBodies = [
      `${"A".repeat(289)} ${knownKey} ${"B".repeat(120)}`,
      `${"A".repeat(289)} ${shapeOnlySk} ${"B".repeat(120)}`,
      `${"A".repeat(290)} ${shapeOnlyBearer} ${"B".repeat(120)}`,
      JSON.stringify({ error: `${"Q".repeat(272)} key=${knownKey} detail` }),
      JSON.stringify({ error: `${"Q".repeat(272)} key=${shapeOnlySk} detail` }),
      `${"C".repeat(389)} ${knownKey} ${"D".repeat(120)}`,
      `${"C".repeat(389)} ${shapeOnlySk} ${"D".repeat(120)}`,
    ];

    const forbiddenFragments = [
      knownKey,
      knownKey.slice(0, 10),
      knownKey.slice(6, 16),
      knownKey.slice(-8),
      knownKey.slice(-4),
      shapeOnlySk,
      shapeOnlySk.slice(0, 10),
      shapeOnlySk.slice(6, 16),
      shapeOnlySk.slice(-8),
      "tokboundary",
      "99887766",
    ];

    const scenarios = [
      ...boundaryBodies.map((body) => ({
        apiKey: knownKey,
        body,
        forbidden: forbiddenFragments,
      })),
      {
        apiKey: overlapSkKey,
        body: `upstream rejected credential ${overlapSkKey} while authenticating`,
        forbidden: [overlapSkKey, "vendor-pfx", "vendor-pfx-sk", "sk-inner", "tail9999"],
      },
      {
        apiKey: overlapBearerKey,
        body: `upstream rejected header ${overlapBearerKey} while authenticating`,
        forbidden: [overlapBearerKey, "hdrBearer", "innerTok", "9988776655443322"],
      },
    ];

    for (const mode of ["listModels", "chat"] as const) {
      for (const sc of scenarios) {
        errSpy.mockClear();
        const cfg = { baseUrl: "https://api.example.invalid/v1", apiKey: sc.apiKey, name: "test-provider" };
        const connector = vi.fn<(_: PinnedHttpRequest) => Promise<{ status: number; headers: Record<string, string>; body: string }>>()
          .mockResolvedValue({
            status: 400,
            headers: { "content-type": "application/json" },
            body: sc.body,
          });

        let userErr = "";
        try {
          if (mode === "listModels") {
            await listModels(cfg, { lookup: safeLookup, connector, retryDelayMs: 0 });
          } else {
            await chat(cfg, {
              model: "m",
              messages: [{ role: "user", content: "hi" }],
              lookup: safeLookup,
              connector,
              retryDelayMs: 0,
            });
          }
        } catch (e) {
          expect(e).toBeInstanceOf(ModelUnavailableError);
          userErr = e instanceof Error ? e.message : String(e);
        }

        // 保留既有用户错误分类与引用 ID，且 400 不重试
        expect(connector).toHaveBeenCalledTimes(1);
        expect(userErr).toContain("HTTP 400（请求参数被上游拒绝）");
        const refMatch = /\[ref:([0-9a-f]{8})\]/.exec(userErr);
        expect(refMatch).not.toBeNull();

        // 服务端错误日志仅记安全元数据与 refId，绝不含任何凭证片段
        expect(errSpy).toHaveBeenCalledTimes(1);
        const loggedText = errSpy.mock.calls[0]!.map((arg) => String(arg)).join(" ");
        expect(loggedText).toContain(`[llm-upstream][${mode}][${refMatch![1]}]`);
        expect(loggedText).toContain(`"status":400`);
        for (const frag of sc.forbidden) {
          expect(loggedText, `${mode} 服务端日志不得包含敏感片段 ${frag}`).not.toContain(frag);
          expect(userErr, `${mode} 用户错误不得包含敏感片段 ${frag}`).not.toContain(frag);
        }
      }
    }
  });

  it("R3 离线传输层：默认连接器在 400 正文损坏压缩/断流/提前关闭/超限时保留 HTTP 400 仅发 1 次并带 refId，临时 503 仍按约定重试", async () => {
    interface ScriptedRes {
      status: number;
      headers?: Record<string, string>;
      chunks?: Buffer[];
      errorAfterChunks?: Error;
      closeWithoutEnd?: boolean;
    }

    const scripted: ScriptedRes[] = [];
    let callCount = 0;

    vi.spyOn(https, "request").mockImplementation((() => {
      callCount += 1;
      const reqEmitter = new EventEmitter() as unknown as http.ClientRequest;
      reqEmitter.write = (() => true) as typeof reqEmitter.write;
      reqEmitter.destroy = (() => reqEmitter) as typeof reqEmitter.destroy;
      reqEmitter.end = (() => {
        const next = scripted.shift();
        if (!next) {
          throw new Error("未配置 R3 离线响应");
        }
        process.nextTick(() => {
          const resEmitter = new EventEmitter() as unknown as http.IncomingMessage;
          resEmitter.statusCode = next.status;
          resEmitter.headers = next.headers ?? {};
          let destroyed = false;
          resEmitter.destroy = (() => {
            destroyed = true;
            return resEmitter;
          }) as typeof resEmitter.destroy;
          reqEmitter.emit("response", resEmitter);
          for (const chunk of next.chunks ?? []) {
            if (destroyed) break;
            resEmitter.emit("data", chunk);
          }
          if (destroyed) return;
          if (next.errorAfterChunks) {
            resEmitter.emit("error", next.errorAfterChunks);
            return;
          }
          if (next.closeWithoutEnd) {
            resEmitter.emit("close");
            return;
          }
          resEmitter.emit("end");
        });
        return reqEmitter;
      }) as typeof reqEmitter.end;
      return reqEmitter;
    }) as typeof https.request);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const safeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const cfg = {
      baseUrl: "https://api.deepseek.com",
      apiKey: ["sk", "r3", "1234567890abcdef"].join("-"),
      name: "deepseek",
    };

    const deterministic400Cases: Array<{ name: string; res: ScriptedRes; expectedBodyError: string }> = [
      {
        name: "400 损坏 gzip 正文",
        res: {
          status: 400,
          headers: { "content-encoding": "gzip" },
          chunks: [Buffer.from("not-valid-gzip-payload", "utf8")],
        },
        expectedBodyError: "decode_error",
      },
      {
        name: "400 正文断流 error",
        res: {
          status: 400,
          headers: { "content-type": "application/json" },
          chunks: [Buffer.from("{\"err\":", "utf8")],
          errorAfterChunks: new Error("socket hang up"),
        },
        expectedBodyError: "stream_error",
      },
      {
        name: "400 响应流提前关闭",
        res: {
          status: 400,
          headers: { "content-type": "application/json" },
          chunks: [Buffer.from("partial", "utf8")],
          closeWithoutEnd: true,
        },
        expectedBodyError: "stream_closed",
      },
      {
        name: "400 正文超过 16MiB 上限",
        res: {
          status: 400,
          headers: { "content-type": "text/plain" },
          chunks: [Buffer.alloc(16 * 1024 * 1024 + 1, 0x41)],
        },
        expectedBodyError: "oversized",
      },
    ];

    for (const mode of ["listModels", "chat"] as const) {
      for (const tc of deterministic400Cases) {
        callCount = 0;
        errSpy.mockClear();
        scripted.push(tc.res);

        let userErr = "";
        try {
          if (mode === "listModels") {
            await listModels(cfg, { lookup: safeLookup, retryDelayMs: 0 });
          } else {
            await chat(cfg, {
              model: "deepseek-chat",
              messages: [{ role: "user", content: "hi" }],
              lookup: safeLookup,
              retryDelayMs: 0,
            });
          }
        } catch (e) {
          expect(e).toBeInstanceOf(ModelUnavailableError);
          userErr = e instanceof Error ? e.message : String(e);
        }

        expect(callCount, `${mode} ${tc.name} 必须只发 1 次`).toBe(1);
        expect(userErr, `${mode} ${tc.name} 须保留 HTTP 400 分类`).toContain("HTTP 400（请求参数被上游拒绝）");
        const refMatch = /\[ref:([0-9a-f]{8})\]/.exec(userErr);
        expect(refMatch, `${mode} ${tc.name} 须保留 refId`).not.toBeNull();
        expect(errSpy).toHaveBeenCalledTimes(1);
        const loggedText = errSpy.mock.calls[0]!.map((arg) => String(arg)).join(" ");
        expect(loggedText).toContain(`[llm-upstream][${mode}][${refMatch![1]}]`);
        expect(loggedText).toContain(`"bodyError":"${tc.expectedBodyError}"`);
      }
    }

    // 临时故障正例：503（含损坏压缩正文）→ 200，两条入口均按约定重试 1 次并最终成功
    callCount = 0;
    errSpy.mockClear();
    scripted.push(
      { status: 503, headers: { "content-encoding": "gzip" }, chunks: [Buffer.from("corrupt-503", "utf8")] },
      {
        status: 200,
        headers: { "content-type": "application/json" },
        chunks: [Buffer.from(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), "utf8")],
      },
    );
    expect(await listModels(cfg, { lookup: safeLookup, retryDelayMs: 0 })).toEqual(["deepseek-chat"]);
    expect(callCount).toBe(2);

    callCount = 0;
    errSpy.mockClear();
    scripted.push(
      { status: 503, headers: { "content-encoding": "gzip" }, chunks: [Buffer.from("corrupt-503", "utf8")] },
      {
        status: 200,
        headers: { "content-type": "application/json" },
        chunks: [
          Buffer.from(
            JSON.stringify({
              model: "deepseek-chat",
              choices: [{ message: { content: "重试成功" } }],
            }),
            "utf8",
          ),
        ],
      },
    );
    const okChat = await chat(cfg, {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hi" }],
      lookup: safeLookup,
      retryDelayMs: 0,
    });
    expect(okChat.text).toBe("重试成功");
    expect(callCount).toBe(2);
  });

  it("R3 回环正文等待超时：默认连接器收到 400 响应头后正文超时仍保留 HTTP 400 与 refId 且仅发 1 次，外部取消立即停止，503 超时仍重试", async () => {
    type ModeBehavior = { status: number; body?: string; hangBody?: boolean };
    const plan: ModeBehavior[] = [];
    let serverReqCount = 0;

    const server = http.createServer((req, res) => {
      serverReqCount += 1;
      req.resume();
      const next = plan.shift();
      if (!next) {
        res.writeHead(500);
        res.end("missing plan");
        return;
      }
      res.writeHead(next.status, { "content-type": "application/json" });
      res.flushHeaders();
      if (next.hangBody) {
        // 故意保持正文未结束直到对端超时断开
        return;
      }
      res.end(next.body ?? "");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const origHttpRequest = http.request.bind(http);

    try {
      // 保留真实 http.request 与套接字事件顺序，仅将底层目标地址接到本地回环服务
      vi.spyOn(http, "request").mockImplementation(((opts: unknown, cb?: unknown) => {
        const reqOpts = { ...(opts as http.RequestOptions), host: "127.0.0.1", hostname: "127.0.0.1", port, lookup: undefined };
        return origHttpRequest(reqOpts, cb as never);
      }) as typeof http.request);

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const safeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
      const cfg = {
        baseUrl: "http://api.deepseek.com",
        apiKey: ["sk", "loop", "1234567890abcdef"].join("-"),
        name: "deepseek-loopback",
      };

      // 1. listModels 与 chat：400 响应头后正文挂起直到内部超时，必须仅发 1 次且保留 HTTP 400 与 refId
      for (const mode of ["listModels", "chat"] as const) {
        serverReqCount = 0;
        errSpy.mockClear();
        plan.push({ status: 400, hangBody: true });

        let userErr = "";
        try {
          if (mode === "listModels") {
            await listModels(cfg, { lookup: safeLookup, timeoutMs: 120, retryDelayMs: 0 });
          } else {
            await chat(cfg, {
              model: "deepseek-chat",
              messages: [{ role: "user", content: "hi" }],
              lookup: safeLookup,
              timeoutMs: 120,
              retryDelayMs: 0,
            });
          }
        } catch (e) {
          expect(e).toBeInstanceOf(ModelUnavailableError);
          userErr = e instanceof Error ? e.message : String(e);
        }

        expect(serverReqCount, `${mode} 400 正文等待超时必须只发 1 次`).toBe(1);
        expect(userErr).toContain("HTTP 400（请求参数被上游拒绝）");
        const refMatch = /\[ref:([0-9a-f]{8})\]/.exec(userErr);
        expect(refMatch).not.toBeNull();
        expect(errSpy).toHaveBeenCalledTimes(1);
        const loggedText = errSpy.mock.calls[0]!.map((arg) => String(arg)).join(" ");
        expect(loggedText).toContain(`[llm-upstream][${mode}][${refMatch![1]}]`);
        expect(loggedText).toContain(`"bodyError":"body_timeout"`);
      }

      // 2. 外部主动取消（AbortSignal）在 400 正文等待期间触发：立即停止且报「已取消」，不回退为 HTTP 400
      for (const mode of ["listModels", "chat"] as const) {
        serverReqCount = 0;
        plan.push({ status: 400, hangBody: true });
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 40);
        try {
          const run =
            mode === "listModels"
              ? listModels(cfg, { lookup: safeLookup, signal: ac.signal, timeoutMs: 5000, retryDelayMs: 0 })
              : chat(cfg, {
                  model: "deepseek-chat",
                  messages: [{ role: "user", content: "hi" }],
                  lookup: safeLookup,
                  signal: ac.signal,
                  timeoutMs: 5000,
                  retryDelayMs: 0,
                });
          await expect(run).rejects.toThrow(/已取消/);
          expect(serverReqCount).toBe(1);
        } finally {
          clearTimeout(timer);
        }
      }

      // 3. 临时故障正例：503 响应头后正文等待超时 → 重试 1 次收到 200 JSON 并成功
      serverReqCount = 0;
      plan.push(
        { status: 503, hangBody: true },
        { status: 200, body: JSON.stringify({ data: [{ id: "deepseek-chat" }] }) },
      );
      expect(await listModels(cfg, { lookup: safeLookup, timeoutMs: 120, retryDelayMs: 0 })).toEqual(["deepseek-chat"]);
      expect(serverReqCount).toBe(2);

      serverReqCount = 0;
      plan.push(
        { status: 503, hangBody: true },
        {
          status: 200,
          body: JSON.stringify({ model: "deepseek-chat", choices: [{ message: { content: "回环重试成功" } }] }),
        },
      );
      const chatOk = await chat(cfg, {
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
        lookup: safeLookup,
        timeoutMs: 120,
        retryDelayMs: 0,
      });
      expect(chatOk.text).toBe("回环重试成功");
      expect(serverReqCount).toBe(2);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("R3a 回环套接字：原生 HTTP 分块正文解析错误在收到 400 后仅发 1 次并保留分类与 refId，状态前断连与临时故障仍重试", async () => {
    type RawPlan =
      | { kind: "malformed_chunked"; status: number }
      | { kind: "reset_before_status" }
      | { kind: "ok_json"; body: string };

    const plans: RawPlan[] = [];
    let connCount = 0;

    const tcpServer = net.createServer((socket) => {
      connCount += 1;
      const next = plans.shift();
      socket.once("data", () => {
        if (!next || next.kind === "reset_before_status") {
          socket.destroy();
          return;
        }
        if (next.kind === "malformed_chunked") {
          socket.write(
            `HTTP/1.1 ${next.status} Error\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nNOTHEX\r\nbad\r\n0\r\n\r\n`,
          );
          socket.end();
          return;
        }
        const payload = Buffer.from(next.body, "utf8");
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${payload.byteLength}\r\nConnection: close\r\n\r\n`,
        );
        socket.end(payload);
      });
    });

    await new Promise<void>((resolve) => {
      tcpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = tcpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const origHttpRequest = http.request.bind(http);

    try {
      vi.spyOn(http, "request").mockImplementation(((opts: unknown, cb?: unknown) => {
        const reqOpts = { ...(opts as http.RequestOptions), host: "127.0.0.1", hostname: "127.0.0.1", port, lookup: undefined };
        return origHttpRequest(reqOpts, cb as never);
      }) as typeof http.request);

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const safeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
      const cfg = {
        baseUrl: "http://api.deepseek.com",
        apiKey: ["sk", "r3a", "1234567890abcdef"].join("-"),
        name: "deepseek-raw-tcp",
      };

      // 1. 收到 400 响应头后遇到原生分块正文解析错误（HPE_INVALID_CHUNK_SIZE）：仅发 1 次并保留 HTTP 400 + refId
      for (const mode of ["listModels", "chat"] as const) {
        connCount = 0;
        errSpy.mockClear();
        plans.push({ kind: "malformed_chunked", status: 400 });

        let userErr = "";
        try {
          if (mode === "listModels") {
            await listModels(cfg, { lookup: safeLookup, retryDelayMs: 0 });
          } else {
            await chat(cfg, {
              model: "deepseek-chat",
              messages: [{ role: "user", content: "hi" }],
              lookup: safeLookup,
              retryDelayMs: 0,
            });
          }
        } catch (e) {
          expect(e).toBeInstanceOf(ModelUnavailableError);
          userErr = e instanceof Error ? e.message : String(e);
        }

        expect(connCount, `${mode} 原生分块解析错误 400 必须只发 1 次`).toBe(1);
        expect(userErr).toContain("HTTP 400（请求参数被上游拒绝）");
        const refMatch = /\[ref:([0-9a-f]{8})\]/.exec(userErr);
        expect(refMatch).not.toBeNull();
        expect(errSpy).toHaveBeenCalledTimes(1);
        const loggedText = errSpy.mock.calls[0]!.map((arg) => String(arg)).join(" ");
        expect(loggedText).toContain(`[llm-upstream][${mode}][${refMatch![1]}]`);
        expect(loggedText).toContain(`"bodyError":"body_parse_error"`);
      }

      // 2. 尚未收到任何 HTTP 状态码前发生网络断连：按网络错误重试 1 次并成功
      connCount = 0;
      plans.push(
        { kind: "reset_before_status" },
        { kind: "ok_json", body: JSON.stringify({ data: [{ id: "deepseek-chat" }] }) },
      );
      expect(await listModels(cfg, { lookup: safeLookup, retryDelayMs: 0 })).toEqual(["deepseek-chat"]);
      expect(connCount).toBe(2);

      // 3. 收到 503 后发生原生分块正文解析错误：属于临时故障，仍按约定重试 1 次并成功
      connCount = 0;
      plans.push(
        { kind: "malformed_chunked", status: 503 },
        {
          kind: "ok_json",
          body: JSON.stringify({ model: "deepseek-chat", choices: [{ message: { content: "分块重试成功" } }] }),
        },
      );
      const okChat = await chat(cfg, {
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
        lookup: safeLookup,
        retryDelayMs: 0,
      });
      expect(okChat.text).toBe("分块重试成功");
      expect(connCount).toBe(2);
    } finally {
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  });

  it("R3b：DNS 等待期间外部取消立即结束且不重试，单次超时独立于 DNS 返回生效，迟到解析结果绝不发起连接", async () => {
    const cfg = {
      baseUrl: "https://slow-dns.example.invalid/v1",
      apiKey: ["sk", "r3b", "1234567890abcdef"].join("-"),
      name: "slow-dns",
    };

    for (const mode of ["listModels", "chat"] as const) {
      // 1. 外部取消：DNS 尚未返回时 abort，无需等待 DNS 释放即刻拒绝且不重试，迟到解析后 connector 仍为 0 次
      let releaseDns!: (addrs: Array<{ address: string; family: number }>) => void;
      const blockingLookup = vi.fn(
        () =>
          new Promise<Array<{ address: string; family: number }>>((resolve) => {
            releaseDns = resolve;
          }),
      );
      const connectorMock = vi.fn();
      const ac = new AbortController();

      const runPromise =
        mode === "listModels"
          ? listModels(cfg, { lookup: blockingLookup, connector: connectorMock, signal: ac.signal, retryDelayMs: 0 })
          : chat(cfg, {
              model: "m",
              messages: [{ role: "user", content: "hi" }],
              lookup: blockingLookup,
              connector: connectorMock,
              signal: ac.signal,
              retryDelayMs: 0,
            });

      await new Promise((r) => setTimeout(r, 15));
      ac.abort();
      await expect(runPromise).rejects.toThrow(/已取消/);
      expect(blockingLookup).toHaveBeenCalledTimes(1);
      expect(connectorMock).not.toHaveBeenCalled();

      // 释放迟到的 DNS 结果并微等一轮事件循环，确认绝不会延迟建连
      releaseDns([{ address: "93.184.216.34", family: 4 }]);
      await new Promise((r) => setTimeout(r, 15));
      expect(connectorMock).not.toHaveBeenCalled();

      // 2. 单次超时（无外部 signal）：DNS 阻塞 90ms > timeoutMs 20ms，单次超时先触发，迟到解析结果绝不发起连接
      const slowLookup = vi.fn(
        () =>
          new Promise<Array<{ address: string; family: number }>>((resolve) => {
            setTimeout(() => resolve([{ address: "93.184.216.34", family: 4 }]), 90);
          }),
      );
      const timeoutConnector = vi.fn();
      const started = Date.now();
      const timeoutRun =
        mode === "listModels"
          ? listModels(cfg, { lookup: slowLookup, connector: timeoutConnector, timeoutMs: 20, retryDelayMs: 0 })
          : chat(cfg, {
              model: "m",
              messages: [{ role: "user", content: "hi" }],
              lookup: slowLookup,
              connector: timeoutConnector,
              timeoutMs: 20,
              retryDelayMs: 0,
            });

      await expect(timeoutRun).rejects.toThrow(ModelUnavailableError);
      const elapsed = Date.now() - started;
      expect(elapsed, `${mode} DNS 单次超时应独立生效而非等待 2×90ms`).toBeLessThan(120);
      expect(slowLookup).toHaveBeenCalledTimes(2);
      expect(timeoutConnector).not.toHaveBeenCalled();

      // 等待迟到的 DNS 定时器全部落定，确认迟到解析结果仍未触发任何连接
      await new Promise((r) => setTimeout(r, 100));
      expect(timeoutConnector).not.toHaveBeenCalled();
    }
  });

  it("4xx 确定性错误仅发 1 次、5xx/429 重试 1 次、上游原文不回传客户端且支持 AbortSignal 立即中止", async () => {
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

    // 1. 401 鉴权错误：绝不重试，且错误消息不含上游原文和密钥
    const conn401 = vi.fn().mockResolvedValue({
      status: 401,
      headers: {},
      body: `{"error":"INTERNAL_SECRET_DUMP ${fakeKey2} metadata=iam"}`,
    });
    let err401 = "";
    try {
      await chat(cfg, {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        lookup: safeLookup,
        connector: conn401,
        retryDelayMs: 0,
      });
    } catch (e) {
      err401 = e instanceof Error ? e.message : String(e);
    }
    expect(conn401).toHaveBeenCalledTimes(1);
    expect(err401).toContain("HTTP 401");
    expect(err401).toMatch(/\[ref:[0-9a-f]{8}\]/);
    expect(err401).not.toContain("INTERNAL_SECRET_DUMP");
    expect(err401).not.toContain(fakeKey2);
    expect(errSpy).toHaveBeenCalled();

    // 2. 502 → 200：自动重试 1 次并成功
    const conn502ThenOk = vi
      .fn()
      .mockResolvedValueOnce({ status: 502, headers: {}, body: "bad gateway" })
      .mockResolvedValueOnce({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          choices: [{ message: { content: "好" } }],
          model: "m",
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
      });
    const out = await chat(cfg, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      lookup: safeLookup,
      connector: conn502ThenOk,
      retryDelayMs: 0,
    });
    expect(conn502ThenOk).toHaveBeenCalledTimes(2);
    expect(out.text).toBe("好");

    // 3. 外部 AbortSignal 已取消：0 次发包，立即中止
    const connAbort = vi.fn();
    const ac = new AbortController();
    ac.abort();
    await expect(
      chat(cfg, {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        lookup: safeLookup,
        connector: connAbort,
        signal: ac.signal,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/已取消/);
    expect(connAbort).not.toHaveBeenCalled();
  });

  it("POST /api/llm 拦截内联 probe SSRF 与非法 UUID/contextLen 参数，且 9 条 AI 路由均导出 maxDuration=60", async () => {
    const connectorSpy = vi.spyOn(llmTransport, "connector");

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
    expect(connectorSpy).not.toHaveBeenCalled();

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
