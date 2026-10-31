import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, userId: "" }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId } }),
}));

import { GET, PUT } from "@/app/api/settings/chat/route";
import * as schema from "@/db/schema";
import { appUser, userChatSetting } from "@/db/schema";
import {
  DEFAULT_CHAT_SETTINGS,
  TONE_TEMPERATURE,
  loadChatSettings,
} from "@/lib/chat/settings";

/**
 * 对话设置（SPEC §4.9）：默认值、读写、非法值 400、账号隔离。
 * 用同进程 PGlite 真迁移，不连线上库。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let userA = "";
let userB = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([{ email: "chat-settings-a@test.invalid" }, { email: "chat-settings-b@test.invalid" }])
    .returning();
  userA = users[0]!.id;
  userB = users[1]!.id;
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  state.userId = userA;
  await db.delete(userChatSetting);
});

interface SettingsResponse {
  ok: boolean;
  error?: string;
  data?: {
    length: string;
    historyLimit: number;
    tone: string;
    defaults: { length: string; historyLimit: number; tone: string };
    toneTemperature: Record<string, number>;
    options: { lengths: string[]; historyLimits: number[]; tones: string[] };
  };
}

async function callGet(): Promise<SettingsResponse> {
  const response = await GET();
  expect(response.status).toBe(200);
  return (await response.json()) as SettingsResponse;
}

async function callPut(body: Record<string, unknown>, status = 200): Promise<SettingsResponse> {
  const response = await PUT(
    new Request("http://localhost/api/settings/chat", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBe(status);
  return (await response.json()) as SettingsResponse;
}

describe("对话设置默认值", () => {
  it("未设置时返回默认（适中/24/平衡），且不写库", async () => {
    const body = await callGet();
    expect(body.ok).toBe(true);
    expect(body.data!.length).toBe("适中");
    expect(body.data!.historyLimit).toBe(24);
    expect(body.data!.tone).toBe("平衡");
    expect(body.data!.defaults).toEqual({ length: "适中", historyLimit: 24, tone: "平衡" });
    expect(await db.select().from(userChatSetting)).toHaveLength(0);
  });

  it("模块层默认值与温度映射固定：稳重 0.5／平衡 0.7／多变 0.9", async () => {
    expect(DEFAULT_CHAT_SETTINGS).toEqual({ length: "适中", historyLimit: 24, tone: "平衡" });
    expect(TONE_TEMPERATURE).toEqual({ 稳重: 0.5, 平衡: 0.7, 多变: 0.9 });
    expect(await loadChatSettings(db, userA)).toEqual({ length: "适中", historyLimit: 24, tone: "平衡" });
  });
});

describe("读写与校验", () => {
  it("PUT 合法三档后 GET 返回新值；再次 PUT 覆盖同一行", async () => {
    const saved = await callPut({ length: "详尽", historyLimit: 40, tone: "多变" });
    expect(saved.ok).toBe(true);
    expect(saved.data!.toneTemperature["多变"]).toBe(0.9);
    expect((await callGet()).data).toMatchObject({ length: "详尽", historyLimit: 40, tone: "多变" });

    await callPut({ length: "简短", historyLimit: 12, tone: "稳重" });
    const rows = await db.select().from(userChatSetting);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.length).toBe("简短");
    expect(rows[0]!.historyLimit).toBe(12);
    expect(rows[0]!.tone).toBe("稳重");
  });

  it("非法篇幅／条数／用词都返回 400，且不落库", async () => {
    await callPut({ length: "很长", historyLimit: 24, tone: "平衡" }, 400);
    await callPut({ length: "适中", historyLimit: 30, tone: "平衡" }, 400);
    await callPut({ length: "适中", historyLimit: 24, tone: "随机" }, 400);
    expect(await db.select().from(userChatSetting)).toHaveLength(0);
  });

  it("缺字段、非 JSON 对象返回 400", async () => {
    await callPut({ length: "适中" }, 400);
    const response = await PUT(
      new Request("http://localhost/api/settings/chat", { method: "PUT", body: "not json" }),
    );
    expect(response.status).toBe(400);
  });
});

describe("账号隔离：A 读不到也改不了 B 的设置", () => {
  it("A 保存后 B 仍是默认；B 保存不影响 A", async () => {
    await callPut({ length: "详尽", historyLimit: 40, tone: "多变" });
    state.userId = userB;
    const bDefault = await callGet();
    expect(bDefault.data).toMatchObject({ length: "适中", historyLimit: 24, tone: "平衡" });

    await callPut({ length: "简短", historyLimit: 12, tone: "稳重" });
    state.userId = userA;
    const a = await callGet();
    expect(a.data).toMatchObject({ length: "详尽", historyLimit: 40, tone: "多变" });

    const rows = await db.select().from(userChatSetting);
    expect(rows).toHaveLength(2);
  });
});
