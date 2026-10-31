import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ getDb: () => state.db }));

import { encryptKey } from "@/lib/crypto";
import { routeAvailability } from "@/ai/runTask";
import * as schema from "@/db/schema";
import { model, provider, taskRoute } from "@/db/schema";

/**
 * D⑥″ R3：模型路由可用性的三态。
 *
 * 与 runTask 共用同一个 resolveRoute，不绕过主/备路由、不改选择逻辑；
 * 这里只验证「确未配置 / 配置读取或解密异常 / 可用」的判定，且不泄漏细节。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
const originalSecret = process.env.APP_SECRET;

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
}, 60_000);

beforeEach(async () => {
  state.db = db;
  process.env.APP_SECRET = "route-availability-secret";
  await db.delete(taskRoute);
  await db.delete(model);
  await db.delete(provider);
});

afterAll(async () => {
  if (originalSecret === undefined) delete process.env.APP_SECRET;
  else process.env.APP_SECRET = originalSecret;
  await client.close();
});

async function addRoute(opts: {
  encryptedKey?: string | null;
  disabledModel?: boolean;
  noRouteModels?: boolean;
  fallbackOnly?: boolean;
} = {}): Promise<void> {
  const [p] = await db
    .insert(provider)
    .values({
      name: `provider-${Math.random()}`,
      baseUrl: "https://example.invalid/v1",
      apiKeyEncrypted: opts.encryptedKey ?? null,
    })
    .returning();
  const [m] = await db
    .insert(model)
    .values({
      providerId: p!.id,
      modelId: "fake-model",
      enabled: !opts.disabledModel,
    })
    .returning();
  await db.insert(taskRoute).values({
    taskKey: "npc_chat",
    primaryModelId: opts.noRouteModels ? null : opts.fallbackOnly ? null : m!.id,
    fallbackModelId: opts.fallbackOnly ? m!.id : null,
  });
}

describe("routeAvailability：未配置 / 配置异常 / 可用", () => {
  it("没有 task_route 行：确未配置", async () => {
    expect(await routeAvailability("npc_chat")).toBe("not_configured");
  });

  it("有路由但 provider 没填 key：确未配置，不误报配置异常", async () => {
    await addRoute({ encryptedKey: null });
    expect(await routeAvailability("npc_chat")).toBe("not_configured");
  });

  it("模型被禁用：该路不可用，确未配置", async () => {
    await addRoute({ encryptedKey: encryptKey("sk-test", "route-availability-secret"), disabledModel: true });
    expect(await routeAvailability("npc_chat")).toBe("not_configured");
  });

  it("APP_SECRET 不匹配导致解钥失败：配置异常（不是未配置）", async () => {
    await addRoute({ encryptedKey: encryptKey("sk-test", "old-secret") });
    process.env.APP_SECRET = "new-secret";
    expect(await routeAvailability("npc_chat")).toBe("config_error");
  });

  it("密钥可用：可用；只有备用模型也算可用（保持主备路由）", async () => {
    await addRoute({ encryptedKey: encryptKey("sk-test", "route-availability-secret") });
    expect(await routeAvailability("npc_chat")).toBe("configured");
  });

  it("只有备用模型也判为可用，不影响主/备选择逻辑", async () => {
    await addRoute({
      encryptedKey: encryptKey("sk-test", "route-availability-secret"),
      fallbackOnly: true,
    });
    expect(await routeAvailability("npc_chat")).toBe("configured");
  });

  it("配置读取本身抛异常：配置异常，不泄漏异常内容", async () => {
    state.db = {
      select() {
        throw new Error("db down with secret sk-live-SECRET");
      },
    };
    expect(await routeAvailability("npc_chat")).toBe("config_error");
    state.db = db;
  });
});
