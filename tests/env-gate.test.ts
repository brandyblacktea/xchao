import { afterEach, describe, expect, test, vi } from "vitest";

/**
 * 门禁必须 fail closed：任何「线上」判定下，缺 APP_PASSWORD 都不得放行。
 *
 * 这组用例是为一个真实缺陷加的回归网——原先 isProduction() 用 `&&` 连接
 * NODE_ENV 与 VERCEL，导致非 Vercel 的生产部署下整站无口令放行（审阅时实测确认）。
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function envWith(vars: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(vars)) {
    vi.stubEnv(k, v as string);
  }
  return await import("../src/auth/env");
}

describe("isProduction 的判定", () => {
  test("Vercel 上视为线上", async () => {
    const { isProduction } = await envWith({ NODE_ENV: "production", VERCEL: "1" });
    expect(isProduction()).toBe(true);
  });

  test("非 Vercel 的生产部署同样视为线上（原缺陷所在）", async () => {
    const { isProduction } = await envWith({ NODE_ENV: "production", VERCEL: undefined });
    expect(isProduction()).toBe(true);
  });

  test("只有 VERCEL 而 NODE_ENV 非 production，也视为线上", async () => {
    const { isProduction } = await envWith({ NODE_ENV: "development", VERCEL: "1" });
    expect(isProduction()).toBe(true);
  });

  test("本地开发不是线上", async () => {
    const { isProduction } = await envWith({ NODE_ENV: "development", VERCEL: undefined });
    expect(isProduction()).toBe(false);
  });
});

describe("isAuthDisabled 必须 fail closed", () => {
  test("非 Vercel 生产 + 未设口令 → 不放行", async () => {
    const { isAuthDisabled } = await envWith({
      NODE_ENV: "production",
      VERCEL: undefined,
      APP_PASSWORD: undefined,
    });
    expect(isAuthDisabled()).toBe(false);
  });

  test("Vercel 生产 + 未设口令 → 不放行", async () => {
    const { isAuthDisabled } = await envWith({
      NODE_ENV: "production",
      VERCEL: "1",
      APP_PASSWORD: undefined,
    });
    expect(isAuthDisabled()).toBe(false);
  });

  test("本地开发 + 未设口令 → 放行（开发便利，刻意为之）", async () => {
    const { isAuthDisabled } = await envWith({
      NODE_ENV: "development",
      VERCEL: undefined,
      APP_PASSWORD: undefined,
    });
    expect(isAuthDisabled()).toBe(true);
  });

  test("设了口令 → 一律不放行", async () => {
    const { isAuthDisabled } = await envWith({
      NODE_ENV: "development",
      VERCEL: undefined,
      APP_PASSWORD: "secret",
    });
    expect(isAuthDisabled()).toBe(false);
  });
});

describe("resolveSessionSecret", () => {
  test("线上缺 APP_SECRET → null（调用方按拒绝服务处理）", async () => {
    const { resolveSessionSecret } = await envWith({
      NODE_ENV: "production",
      VERCEL: undefined,
      APP_SECRET: undefined,
    });
    expect(resolveSessionSecret()).toBeNull();
  });

  test("本地缺 APP_SECRET → 退回开发密钥", async () => {
    const { resolveSessionSecret, DEV_SESSION_SECRET } = await envWith({
      NODE_ENV: "development",
      VERCEL: undefined,
      APP_SECRET: undefined,
    });
    expect(resolveSessionSecret()).toBe(DEV_SESSION_SECRET);
  });
});
