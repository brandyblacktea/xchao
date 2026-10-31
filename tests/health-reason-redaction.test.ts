import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /api/health 是**公开**接口（src/proxy.ts 放行，无需登录）。库探针与引擎探针
 * 失败时，reason 只能是「粗分类 + 编号」，原始异常（主机名、库名、SQL、响应体）
 * 不得出现在响应里；原文脱敏后带同一编号写服务端日志。
 *
 * 这组同时锁住 ok 判定：探针失败时 ok 必须为 false，且 manifestOk 判定不变。
 */

const state = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => ({ execute: state.execute }) }));

import { GET } from "@/app/api/health/route";

type ProbeBody = {
  ok: boolean;
  dbProbe?: { reachable: boolean; reason?: string; fingerprint?: string | null };
  engineProbe?: {
    reachable: boolean;
    manifestOk?: boolean;
    status?: number;
    reason?: string;
  };
};

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("DATABASE_URL", "postgres://test.invalid/test");
  vi.stubEnv("ENGINE_BASE_URL", "https://engine.test.internal");
  vi.stubEnv("ENGINE_TOKEN", "test-token");
});

afterEach(() => {
  errorSpy.mockRestore();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  state.execute.mockReset();
});

function idOf(reason: string): string {
  const m = reason.match(/编号 ([0-9a-f]{8})/);
  expect(m, `reason 里必须有编号：${reason}`).not.toBeNull();
  return m![1]!;
}

async function callDb(): Promise<ProbeBody> {
  const res = await GET(new Request("http://localhost/api/health?db=1"));
  return (await res.json()) as ProbeBody;
}

async function callEngine(): Promise<ProbeBody> {
  const res = await GET(new Request("http://localhost/api/health?engine=1"));
  return (await res.json()) as ProbeBody;
}

describe("健康探针失败原因脱敏（公开接口）", () => {
  it("数据库异常：reason 只给粗分类+编号，响应不含 Failed query/主机名/口令，日志脱敏带同一编号", async () => {
    // 运行时拼出凭证形状，源码里不落静态密钥/连接串字面量（避免凭证扫描误报）。
    const scheme = ["postgres", "//"].join(":");
    const password = ["db", "super", "secret"].join("-");
    const host = ["db", "internal", "prod"].join(".");
    state.execute.mockRejectedValue(
      new Error(
        `Failed query: select current_database() from pg_control_system()\n`
        + `params: ${scheme}xchao:${password}@${host}:5432/neondb\nhost=${host}`,
      ),
    );

    const body = await callDb();
    expect(body.dbProbe?.reachable).toBe(false);
    expect(body.ok).toBe(false);

    const reason = String(body.dbProbe?.reason);
    expect(reason).toMatch(/^数据库不可用（编号 [0-9a-f]{8}）$/);
    const raw = JSON.stringify(body);
    for (const leak of ["Failed query", "params:", host, password, "neondb", "pg_control_system"]) {
      expect(raw, `公开响应不得出现「${leak}」`).not.toContain(leak);
    }

    // 日志：同一编号、口令被脱敏成 ***。
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const log = String(errorSpy.mock.calls[0]![0]);
    expect(log).toContain("[api-error][GET /api/health?db=1]");
    expect(log).toContain(idOf(reason));
    expect(log).toContain("***");
    expect(log).not.toContain(password);
  });

  it("数据库超时：reason 为「超时」+编号，不出现内部报错原文", async () => {
    state.execute.mockRejectedValue(new Error("库探活超时：connect ETIMEDOUT 10.0.0.9:5432"));

    const body = await callDb();
    expect(body.ok).toBe(false);
    const reason = String(body.dbProbe?.reason);
    expect(reason).toMatch(/^超时（编号 [0-9a-f]{8}）$/);
    expect(JSON.stringify(body)).not.toContain("10.0.0.9");
    expect(JSON.stringify(body)).not.toContain("connect ETIMEDOUT");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]![0])).toContain(idOf(reason));
  });

  it("引擎超时：reason 为「超时」+编号，不出现底层 abort 原文，ok 必须为 false", async () => {
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(timeoutErr);

    const body = await callEngine();
    expect(body.ok).toBe(false);
    expect(body.engineProbe?.reachable).toBe(false);
    const reason = String(body.engineProbe?.reason);
    expect(reason).toMatch(/^超时（编号 [0-9a-f]{8}）$/);
    expect(JSON.stringify(body)).not.toContain("aborted due to timeout");
    expect(String(errorSpy.mock.calls[0]![0])).toContain(idOf(reason));
  });

  it("引擎 HTTP 非 200：reason 只给「HTTP 非 200」+编号，不回显响应体", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Internal error at engine.internal:5432 running select", { status: 500 }),
    );

    const body = await callEngine();
    expect(body.ok).toBe(false);
    expect(body.engineProbe?.reachable).toBe(false);
    expect(body.engineProbe?.status).toBe(500);
    const reason = String(body.engineProbe?.reason);
    expect(reason).toMatch(/^HTTP 非 200（编号 [0-9a-f]{8}）$/);
    expect(JSON.stringify(body)).not.toContain("engine.internal:5432");
    expect(JSON.stringify(body)).not.toContain("running select");
  });

  it("引擎 200 但响应不是合法 JSON：reachable=false、reason 粗分类+编号、ok=false", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<<<not json>>> engine.internal", { status: 200 }),
    );

    const body = await callEngine();
    expect(body.ok).toBe(false);
    expect(body.engineProbe?.reachable).toBe(false);
    const reason = String(body.engineProbe?.reason);
    expect(reason).toMatch(/^响应不是合法 JSON（编号 [0-9a-f]{8}）$/);
    expect(JSON.stringify(body)).not.toContain("not json");
    expect(JSON.stringify(body)).not.toContain("engine.internal");
  });

  it("Vercel 部署保护墙：reason 仍为粗分类+编号，不回显 HTML", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<!DOCTYPE html><html><title>Authentication Required</title></html>", { status: 401 }),
    );

    const body = await callEngine();
    expect(body.ok).toBe(false);
    const reason = String(body.engineProbe?.reason);
    expect(reason).toMatch(/^被 Vercel 部署保护挡住，HTTP 非 200（编号 [0-9a-f]{8}）$/);
    expect(JSON.stringify(body)).not.toContain("<!DOCTYPE");
  });

  it("ok 判定保持：manifestOk=false 的 200 响应仍 reachable=true 但 ok=false", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({ engineFiles: { "sim.py": true }, manifestOk: false, currentArtifactId: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const body = await callEngine();
    expect(body.engineProbe?.reachable).toBe(true);
    expect(body.engineProbe?.manifestOk).toBe(false);
    expect(body.ok).toBe(false);
  });
});
