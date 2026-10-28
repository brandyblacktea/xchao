import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...await original<typeof import("@/lib/api")>(), apiUser: async () => ({ user: { id: "测试玩家" } }),
}));
import { GET, POST } from "@/app/api/llm/route";
import { model, provider, taskRoute } from "@/db/schema";
import { encryptKey } from "@/lib/crypto";
import { hasRoute, runTask } from "@/ai/runTask";

const client = new PGlite();
const db = drizzle(client);
const models: string[] = [];
beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  for (const name of ["a", "b", "c"]) {
    const [p] = await db.insert(provider).values({ name, baseUrl: `https://${name}.invalid/v1`,
      apiKeyEncrypted: encryptKey("仅用于测试的凭证", "当前测试密钥") }).returning();
    const [m] = await db.insert(model).values({ providerId: p!.id, modelId: "同名模型", caps: { text: true } }).returning();
    models.push(m!.id);
  }
}, 30000);
afterAll(async () => { await client.close(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
async function post(body: Record<string, unknown>) {
  const response = await POST(new Request("http://localhost/api/llm", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.ok).toBe(true);
  return result.data;
}

describe("角色选模的保存读取与调用", () => {
  it("只改主模型保留备用，只改备用保留主模型", async () => {
    await post({ op: "route", taskKeys: ["npc_chat"], primaryModelId: models[0], fallbackModelId: models[1] });
    await post({ op: "route", taskKeys: ["npc_chat"], primaryModelId: models[2] });
    let rows = await db.select().from(taskRoute);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.primaryModelId).toBe(models[2]);
    expect(rows[0]!.fallbackModelId).toBe(models[1]);
    await post({ op: "route", taskKeys: ["npc_chat"], fallbackModelId: models[0] });
    rows = await db.select().from(taskRoute);
    expect(rows[0]!.primaryModelId).toBe(models[2]);
    expect(rows[0]!.fallbackModelId).toBe(models[0]);
  });

  it("聊天和回奏独立配置，读取后仍保持各自模型", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    await post({ op: "route", taskKeys: ["npc_reply"], primaryModelId: models[1] });
    const body = await (await GET()).json();
    const chat = body.data.routes.find((r: { taskKey: string }) => r.taskKey === "npc_chat");
    const reply = body.data.routes.find((r: { taskKey: string }) => r.taskKey === "npc_reply");
    expect(chat.primaryModelId).toBe(models[2]);
    expect(reply.primaryModelId).toBe(models[1]);
    expect(body.data.taskKeys).toContain("npc_chat");
    expect(body.data.taskKeys).toContain("npc_reply");
  });

  it("路由实际解析到刚保存的供应商模型（模型调用使用桩）", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: "测试回应" } }] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await hasRoute("npc_chat")).toBe(true);
    const out = await runTask({ taskKey: "npc_chat", system: "测试", user: "测试" });
    expect(out.text).toBe("测试回应");
    expect(out.providerName).toBe("c");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://c.invalid/v1/chat/completions");
  });

  it("会议纪要可选主/备用模型并保存读取（meeting_summary）", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    await post({ op: "route", taskKeys: ["meeting_summary"], primaryModelId: models[0], fallbackModelId: models[1] });
    const body = await (await GET()).json();
    const route = body.data.routes.find((r: { taskKey: string }) => r.taskKey === "meeting_summary");
    expect(body.data.taskKeys).toContain("meeting_summary");
    expect(route.primaryModelId).toBe(models[0]);
    expect(route.fallbackModelId).toBe(models[1]);
    expect(await hasRoute("meeting_summary")).toBe(true);
  });

  it("显式清空备用时才删除备用配置", async () => {
    await post({ op: "route", taskKeys: ["npc_chat"], fallbackModelId: null });
    const body = await (await GET()).json();
    const route = body.data.routes.find((r: { taskKey: string }) => r.taskKey === "npc_chat");
    expect(route.primaryModelId).toBe(models[2]);
    expect(route.fallbackModelId).toBeNull();
  });
});
