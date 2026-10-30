import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => ({ execute: state.execute }) }));

import { GET } from "@/app/api/health/route";

describe("引擎探针健康检查 (/api/health?engine=1) (R7)", () => {
  beforeEach(() => {
    vi.stubEnv("ENGINE_BASE_URL", "https://engine.test.internal");
    vi.stubEnv("ENGINE_TOKEN", "test-token");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("当 diag 返回 manifestOk: true 时，/api/health?engine=1 的 ok 为 true 并携带制品信息", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          python: "3.12.15",
          numpy: "2.3.3",
          engineFiles: { "sim.py": true },
          manifestOk: true,
          currentArtifactId: "v1.2-s0-a2f4c0c",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await GET(new Request("http://localhost/api/health?engine=1"));
    const body = (await res.json()) as {
      ok: boolean;
      engineProbe?: {
        reachable: boolean;
        manifestOk: boolean;
        currentArtifactId: string | null;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.engineProbe).toBeDefined();
    expect(body.engineProbe?.reachable).toBe(true);
    expect(body.engineProbe?.manifestOk).toBe(true);
    expect(body.engineProbe?.currentArtifactId).toBe("v1.2-s0-a2f4c0c");
  });

  it("当 diag 返回 manifestOk: false 时，/api/health?engine=1 的 ok 必须为 false (R7)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          python: "3.12.15",
          numpy: "2.3.3",
          engineFiles: { "sim.py": true },
          manifestOk: false,
          currentArtifactId: "v1.2-s0-a2f4c0c",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await GET(new Request("http://localhost/api/health?engine=1"));
    const body = (await res.json()) as {
      ok: boolean;
      engineProbe?: {
        reachable: boolean;
        manifestOk: boolean;
        currentArtifactId: string | null;
      };
    };
    expect(body.engineProbe).toBeDefined();
    expect(body.engineProbe?.reachable).toBe(true);
    expect(body.engineProbe?.manifestOk).toBe(false);
    expect(body.engineProbe?.currentArtifactId).toBe("v1.2-s0-a2f4c0c");
    expect(body.ok).toBe(false);
  });

  it("当 diag 返回非 200 或网络失败时，/api/health?engine=1 的 ok 必须为 false", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Internal Server Error", { status: 500 }),
    );

    const res = await GET(new Request("http://localhost/api/health?engine=1"));
    const body = (await res.json()) as {
      ok: boolean;
      engineProbe?: { reachable: boolean };
    };
    expect(body.engineProbe?.reachable).toBe(false);
    expect(body.ok).toBe(false);
  });

  it("当不带 ?engine=1 时，不进行引擎探测且 ok 为 true", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const res = await GET(new Request("http://localhost/api/health"));
    const body = (await res.json()) as {
      ok: boolean;
      engineProbe?: unknown;
    };
    expect(body.ok).toBe(true);
    expect(body.engineProbe).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
