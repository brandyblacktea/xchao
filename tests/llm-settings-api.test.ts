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
import { providerDeleteImpact } from "@/app/settings/llm/settings-form";
import { model, provider, taskRoute } from "@/db/schema";
import { decryptKey, encryptKey } from "@/lib/crypto";
import { llmTransport } from "@/ai/openai-compatible";
import { hasRoute, runTask } from "@/ai/runTask";
import { eq } from "drizzle-orm";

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
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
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
    vi.spyOn(llmTransport, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const connectorMock = vi.spyOn(llmTransport, "connector").mockResolvedValue({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ choices: [{ message: { content: "测试回应" } }] }),
    });
    expect(await hasRoute("npc_chat")).toBe(true);
    const out = await runTask({ taskKey: "npc_chat", system: "测试", user: "测试" });
    expect(out.text).toBe("测试回应");
    expect(out.providerName).toBe("c");
    expect(connectorMock.mock.calls[0]![0].url.toString()).toBe("https://c.invalid/v1/chat/completions");
    expect(connectorMock.mock.calls[0]![0].addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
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

describe("已配服务商的编辑与删除", () => {
  let targetProviderId = "";
  let targetModelId = "";

  it("更新时 apiKey 留空密文不变，填新 key 密文变化且末四位更新", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    const created = await post({
      op: "provider",
      name: "待编辑商",
      baseUrl: "https://edit.invalid/v1",
      preset: "deepseek",
      apiKey: "sk-test-0001",
    });
    targetProviderId = created.id;

    const [beforeRow] = await db.select().from(provider).where(eq(provider.id, targetProviderId));
    expect(beforeRow?.apiKeyEncrypted).toMatch(/^v1:/);
    const initialCipher = beforeRow!.apiKeyEncrypted!;

    // 1) apiKey 留空：密文保持原样不变
    await post({
      op: "provider",
      id: targetProviderId,
      name: "待编辑商",
      baseUrl: "https://edit.invalid/v1",
      preset: "deepseek",
      apiKey: "",
    });
    const [afterEmptyRow] = await db.select().from(provider).where(eq(provider.id, targetProviderId));
    expect(afterEmptyRow?.apiKeyEncrypted).toBe(initialCipher);

    let getBody = await (await GET()).json();
    let item = getBody.data.providers.find((p: { id: string }) => p.id === targetProviderId);
    expect(item.keyMasked).toBe("…0001");

    // 2) 填入新 key：密文变化，末四位变为新 key 的末四位
    await post({
      op: "provider",
      id: targetProviderId,
      name: "待编辑商",
      baseUrl: "https://edit.invalid/v1",
      preset: "deepseek",
      apiKey: "sk-test-9876",
    });
    const [afterNewKeyRow] = await db.select().from(provider).where(eq(provider.id, targetProviderId));
    expect(afterNewKeyRow?.apiKeyEncrypted).toMatch(/^v1:/);
    expect(afterNewKeyRow?.apiKeyEncrypted).not.toBe(initialCipher);
    expect(decryptKey(afterNewKeyRow!.apiKeyEncrypted!, "当前测试密钥")).toBe("sk-test-9876");

    const getRes = await GET();
    const rawGet = await getRes.text();
    expect(rawGet).not.toContain("sk-test-9876");
    getBody = JSON.parse(rawGet);
    item = getBody.data.providers.find((p: { id: string }) => p.id === targetProviderId);
    expect(item.keyMasked).toBe("…9876");
  });

  it("更新名称、地址、预设后 GET 返回新值，该供应商已登记的模型和任务路由不受影响", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    const mCreated = await post({
      op: "model",
      providerId: targetProviderId,
      modelId: "gemini-2.5-flash",
      label: "测试模型",
      caps: { text: true, json_schema: true },
    });
    targetModelId = mCreated.id;

    await post({
      op: "route",
      taskKeys: ["parse"],
      primaryModelId: targetModelId,
      fallbackModelId: models[0],
    });
    await post({
      op: "route",
      taskKeys: ["open_parse"],
      primaryModelId: models[1],
      fallbackModelId: targetModelId,
    });
    await post({
      op: "route",
      taskKeys: ["report"],
      primaryModelId: models[0],
      fallbackModelId: models[1],
    });

    await post({
      op: "provider",
      id: targetProviderId,
      name: "已改名的谷歌商",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      preset: "google",
      apiKey: "",
    });

    const body = await (await GET()).json();
    const updatedProvider = body.data.providers.find((p: { id: string }) => p.id === targetProviderId);
    expect(updatedProvider).toMatchObject({
      id: targetProviderId,
      name: "已改名的谷歌商",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      preset: "google",
      keyMasked: "…9876",
    });

    const keptModel = body.data.models.find((m: { id: string }) => m.id === targetModelId);
    expect(keptModel).toMatchObject({
      id: targetModelId,
      providerId: targetProviderId,
      modelId: "gemini-2.5-flash",
    });

    const parseRoute = body.data.routes.find((r: { taskKey: string }) => r.taskKey === "parse");
    expect(parseRoute.primaryModelId).toBe(targetModelId);
    expect(parseRoute.fallbackModelId).toBe(models[0]);
  });

  it("删除供应商后其模型被删除，相关任务的主/备模型为 null，其他供应商的模型和路由不受影响", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    const beforeBody = await (await GET()).json();

    // 先验证删除确认框所用的影响范围计算
    const impact = providerDeleteImpact(
      targetProviderId,
      beforeBody.data.models,
      beforeBody.data.routes,
      beforeBody.data.taskKeys,
    );
    expect(impact.models.map((m) => m.id)).toEqual([targetModelId]);
    expect(impact.routes).toEqual([
      { taskKey: "parse", taskLabel: "解析旨意", sides: ["主模型"] },
      { taskKey: "open_parse", taskLabel: "开放旨意拆解", sides: ["备用模型"] },
    ]);

    await post({ op: "delete_provider", id: targetProviderId });

    const afterBody = await (await GET()).json();
    expect(afterBody.data.providers.some((p: { id: string }) => p.id === targetProviderId)).toBe(false);
    expect(afterBody.data.models.some((m: { id: string }) => m.id === targetModelId)).toBe(false);

    // 其他供应商及其模型仍在
    expect(afterBody.data.providers.map((p: { name: string }) => p.name)).toEqual(["a", "b", "c"]);
    for (const mId of models) {
      expect(afterBody.data.models.some((m: { id: string }) => m.id === mId)).toBe(true);
    }

    // 指向被删模型的槽位变为 null，指向其他供应商模型的槽位保持不变
    const parseRoute = afterBody.data.routes.find((r: { taskKey: string }) => r.taskKey === "parse");
    expect(parseRoute.primaryModelId).toBeNull();
    expect(parseRoute.fallbackModelId).toBe(models[0]);

    const openRoute = afterBody.data.routes.find((r: { taskKey: string }) => r.taskKey === "open_parse");
    expect(openRoute.primaryModelId).toBe(models[1]);
    expect(openRoute.fallbackModelId).toBeNull();

    const reportRoute = afterBody.data.routes.find((r: { taskKey: string }) => r.taskKey === "report");
    expect(reportRoute.primaryModelId).toBe(models[0]);
    expect(reportRoute.fallbackModelId).toBe(models[1]);
  });

  it("更新或删除不存在的 id 返回失败", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    const missingUuid = "00000000-0000-0000-0000-000000000000";

    for (const badId of [missingUuid, "non-existent-id"]) {
      const updateRes = await POST(
        new Request("http://localhost/api/llm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            op: "provider",
            id: badId,
            name: "不存在的服务商",
            baseUrl: "https://missing.invalid/v1",
          }),
        }),
      );
      const updateJson = await updateRes.json();
      expect(updateJson.ok).toBe(false);
      expect(updateJson.error).toContain("服务商不存在");

      const deleteRes = await POST(
        new Request("http://localhost/api/llm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ op: "delete_provider", id: badId }),
        }),
      );
      const deleteJson = await deleteRes.json();
      expect(deleteJson.ok).toBe(false);
      expect(deleteJson.error).toContain("服务商不存在");
    }
  });

  it("改名撞上已有名称返回可读提示，响应体里不出现 Failed query 也不出现密文前缀 v1:", async () => {
    vi.stubEnv("APP_SECRET", "当前测试密钥");
    const getBody = await (await GET()).json();
    const providerB = getBody.data.providers.find((p: { name: string }) => p.name === "b");
    expect(providerB).toBeDefined();

    // 把服务商 b 改名为已存在的 a，同时带上新 apiKey（触发密文参数拼入 SQL）
    const res = await POST(
      new Request("http://localhost/api/llm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "provider",
          id: providerB.id,
          name: "a",
          baseUrl: "https://b.invalid/v1",
          apiKey: "sk-test-5555",
        }),
      }),
    );
    const rawText = await res.text();
    expect(rawText).not.toContain("Failed query");
    expect(rawText).not.toContain("v1:");
    expect(rawText).not.toContain("sk-test-5555");

    const parsed = JSON.parse(rawText);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("已有同名服务商「a」");
  });
});
