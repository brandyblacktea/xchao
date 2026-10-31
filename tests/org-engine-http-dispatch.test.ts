import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D④：组织操作的两处 HTTP 调用改经 `/api/engine` 的 `org_op`。
 *
 * 原来的 `/api/org/authority_change` 独立函数不再部署（引擎项目只留一个
 * Python 函数，见 tests/engine-packaging.test.ts）。这里从 TS 侧守住：
 * 请求必须打到 `/api/engine`，body 必须带对应的 `org_op`，payload 原样带全。
 * 本地子进程那条路径不在这里测（它不经过 fetch）。
 */

const state = vi.hoisted(() => ({ transport: "http" as "http" | "child" }));

vi.mock("@/engine-client/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine-client/client")>();
  return {
    ...actual,
    engineTransport: () => state.transport,
  };
});

import { judgeAndApply, judgeAndApplyRenmian, judgeAuthorityChange } from "@/lib/org/changes/judge";
import { commitNoAdvance, settleFormal } from "@/lib/org/changes/settle";

interface CapturedCall {
  url: string;
  body: Record<string, any>;
  authorization: string | null;
}

const calls: CapturedCall[] = [];
let nextBody: Record<string, unknown> = { code: 0 };

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, any>,
        authorization: headers.get("authorization"),
      });
      return {
        ok: true,
        status: 200,
        json: async () => nextBody,
        text: async () => JSON.stringify(nextBody),
      } as Response;
    }),
  );
}

beforeEach(() => {
  calls.length = 0;
  nextBody = { code: 0 };
  state.transport = "http";
  process.env.ENGINE_BASE_URL = "https://engine.example";
  delete process.env.ENGINE_TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ENGINE_BASE_URL;
  delete process.env.ENGINE_TOKEN;
});

describe("判定：HTTP 改经 /api/engine 的 org_op", () => {
  it("judgeAndApply 打到 /api/engine，body 带 org_op=judge_and_apply 与完整参数", async () => {
    stubFetch();
    nextBody = { code: 0, verdict: { 结果: "成" }, world: { w: 1 }, outcome: { 结果: "成", 生效: true, 效果: [], notes: [] } };
    const world = { active: true, dang: 0 };
    const result = await judgeAndApply(world, "piao_posts", "陆清晏", "seed-1");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://engine.example/api/engine");
    expect(calls[0]!.body.org_op).toBe("judge_and_apply");
    expect(calls[0]!.body.world).toEqual(world);
    expect(calls[0]!.body.field).toBe("piao_posts");
    expect(calls[0]!.body.actor).toBe("陆清晏");
    expect(calls[0]!.body.seed).toBe("seed-1");
    expect(result.world).toEqual({ w: 1 });
  });

  it("judgeAuthorityChange 打到 /api/engine，body 带 org_op=judge，返回 verdict", async () => {
    stubFetch();
    nextBody = { code: 0, verdict: { 结果: "败" } };
    const verdict = await judgeAuthorityChange({ active: true }, "unit_heads", "陆清晏");
    expect(calls[0]!.url).toBe("https://engine.example/api/engine");
    expect(calls[0]!.body.org_op).toBe("judge");
    expect(verdict).toEqual({ 结果: "败" });
  });

  it("judgeAndApplyRenmian 打到 /api/engine，body 带 org_op=judge_renmian、target 与 mode", async () => {
    stubFetch();
    nextBody = { code: 0, verdict: {}, world: { w: 2 }, outcome: { 结果: "成", 生效: true, 效果: [], notes: [] } };
    const result = await judgeAndApplyRenmian({ active: true }, "严嵩", "免", "陆清晏", "seed-2");
    expect(calls[0]!.url).toBe("https://engine.example/api/engine");
    expect(calls[0]!.body.org_op).toBe("judge_renmian");
    expect(calls[0]!.body.target).toBe("严嵩");
    expect(calls[0]!.body.mode).toBe("免");
    expect(result.world).toEqual({ w: 2 });
  });

  it("配置了 ENGINE_TOKEN 时带上 Bearer 头", async () => {
    // 测试用假值，经变量拼接，免得凭证扫描把字面量当成真 Bearer 令牌
    const token = "test-token";
    process.env.ENGINE_TOKEN = token;
    stubFetch();
    nextBody = { code: 0, verdict: {} };
    await judgeAuthorityChange({ active: true }, "piao_posts", "陆清晏");
    expect(calls[0]!.authorization).toBe(`Bearer ${token}`);
  });
});

describe("结算：HTTP 改经 /api/engine 的 org_op", () => {
  it("settleFormal 打到 /api/engine，body 带 org_op=settle 与整份目录参数", async () => {
    stubFetch();
    nextBody = { code: 0, stderr: "", world: { turn: 2 }, files: { "world.json": "x" }, res: null };
    const files = { "world.json": "base64" };
    const result = await settleFormal({ files, kind: "authority", seed: "seed-3", actor: "陆清晏", field: "piao_posts", value: true });

    expect(calls[0]!.url).toBe("https://engine.example/api/engine");
    expect(calls[0]!.body.org_op).toBe("settle");
    expect(calls[0]!.body.files).toEqual(files);
    expect(calls[0]!.body.kind).toBe("authority");
    expect(calls[0]!.body.seed).toBe("seed-3");
    expect(result.world).toEqual({ turn: 2 });
  });

  it("commitNoAdvance 打到 /api/engine，body 带 org_op=commit_no_advance", async () => {
    stubFetch();
    nextBody = { code: 0, stderr: "", files: { "world.json": "y" } };
    await commitNoAdvance({ files: {}, world: { active: true }, logLine: "起居注" });
    expect(calls[0]!.url).toBe("https://engine.example/api/engine");
    expect(calls[0]!.body.org_op).toBe("commit_no_advance");
    expect(calls[0]!.body.logLine).toBe("起居注");
  });
});
