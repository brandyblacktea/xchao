import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
import { llmTransport } from "@/ai/openai-compatible";
import { hasRoute, runTask } from "@/ai/runTask";
import { model, provider, taskRoute } from "@/db/schema";
import { encryptKey } from "@/lib/crypto";

const client = new PGlite();
const db = drizzle(client);
beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
}, 30000);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(async () => { await client.close(); });

describe("真实路由解析中的凭证降级", () => {
  for (const brokenPrimary of [true, false]) {
    it(brokenPrimary ? "主密钥失效时实际调用备用模型" : "备用密钥失效不影响主模型", async () => {
      const key = brokenPrimary ? "parse" : "report";
      vi.stubEnv("APP_SECRET", "当前测试密钥");
      const ids: string[] = [];
      for (const primary of [true, false]) {
        const name = `${key}-${primary ? "主" : "备"}`;
        const [p] = await db.insert(provider).values({
          name, baseUrl: `https://${primary ? "primary" : "fallback"}.invalid`,
          apiKeyEncrypted: encryptKey("仅供测试的凭证", primary === brokenPrimary ? "旧测试密钥" : "当前测试密钥"),
        }).returning();
        const [m] = await db.insert(model).values({ providerId: p!.id, modelId: name }).returning();
        ids.push(m!.id);
      }
      await db.insert(taskRoute).values({ taskKey: key, primaryModelId: ids[0], fallbackModelId: ids[1] });
      vi.spyOn(llmTransport, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      const connectorMock = vi.spyOn(llmTransport, "connector").mockResolvedValue({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          choices: [{ message: { content: "收到" } }], usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      });
      expect(await hasRoute(key)).toBe(true);
      const result = await runTask({ taskKey: key, system: "测试", user: "测试" });
      expect(result.text).toBe("收到");
      expect(result.fallback).toBe(brokenPrimary);
      expect(connectorMock).toHaveBeenCalledTimes(1);
      expect(connectorMock.mock.calls[0]![0].url.toString()).toBe(
        `https://${brokenPrimary ? "fallback" : "primary"}.invalid/v1/chat/completions`,
      );
      expect(connectorMock.mock.calls[0]![0].addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    }, 15000);
  }
});
