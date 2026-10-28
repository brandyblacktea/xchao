import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/db", () => ({ getDb: () => ({ execute: state.execute }) }));
import { GET } from "@/app/api/health/route";

async function probe(sysid: string, events: number, arrayDriver = false, addr = "10.0.0.1") {
  const shape = (row: Record<string, unknown>) => arrayDriver ? [row] : { rows: [row] };
  state.execute.mockResolvedValueOnce(shape({ v: sysid }))
    .mockResolvedValueOnce(shape({ db_name: "neondb", addr, users: 1, saves: 2, events }));
  const response = await GET(new Request("http://localhost/api/health?db=1"));
  return response.json();
}

afterEach(() => { vi.unstubAllEnvs(); state.execute.mockReset(); });

describe("数据库探针身份", () => {
  it("同库写入和连接地址变化不改变指纹", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://test.invalid/test");
    const first = await probe("123456", 4);
    const next = await probe("123456", 5, false, "10.0.0.2");
    expect(first.dbProbe.fingerprint).toBeTruthy();
    expect(next.dbProbe.fingerprint).toBe(first.dbProbe.fingerprint);
  });

  it("线上 postgres-js 的行数组与 PGlite 的 rows 均能取到不同实例身份", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://test.invalid/test");
    const pg = await probe("111111", 0, true);
    const wasm = await probe("222222", 0);
    expect(pg.dbProbe.hasSysid).toBe(true);
    expect(wasm.dbProbe.hasSysid).toBe(true);
    expect(pg.dbProbe.fingerprint).not.toBe(wasm.dbProbe.fingerprint);
  });

  it("没有稳定身份时不以行数制造隔离证据", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://test.invalid/test");
    const result = await probe("", 99);
    expect(result.dbProbe.reachable).toBe(true);
    expect(result.dbProbe.hasSysid).toBe(false);
    expect(result.dbProbe.fingerprint).toBeNull();
  });

  it("实际连库失败时健康结果不能继续报绿", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://test.invalid/test");
    state.execute.mockRejectedValue(new Error("测试连接失败"));
    const response = await GET(new Request("http://localhost/api/health?db=1"));
    const body = await response.json();
    expect(body.dbProbe.reachable).toBe(false);
    expect(body.ok).toBe(false);
  });
});
