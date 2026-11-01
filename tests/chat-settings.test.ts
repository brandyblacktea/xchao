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
import {
  appUser,
  conversation,
  directorNote,
  save as saveTable,
  userChatSetting,
} from "@/db/schema";
import {
  DEFAULT_CHAT_SETTINGS,
  DIRECTOR_EVERY_N_DEFAULT,
  DIRECTOR_EVERY_N_OPTIONS,
  TONE_TEMPERATURE,
  isDirectorEveryN,
  loadChatSettings,
  validateChatSettings,
} from "@/lib/chat/settings";

/**
 * 对话设置（SPEC §4.9）：默认值、读写、非法值 400、账号隔离；
 * 以及「导演提示」开关 / 触发间隔（§4.9 第 1、7 条）与关闭开关后作废未用提示。
 * 用同进程 PGlite 真迁移，不连线上库。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let userA = "";
let userB = "";
let seedSeq = 0;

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
  // 先清提示（外键挂在 conversation/save 上），再清存档（级联会话），最后清设置。
  await db.delete(directorNote);
  await db.delete(saveTable);
  await db.delete(userChatSetting);
});

interface SettingsResponse {
  ok: boolean;
  error?: string;
  data?: {
    length: string;
    historyLimit: number;
    tone: string;
    directorEnabled: boolean;
    directorEveryN: number;
    defaults: {
      length: string;
      historyLimit: number;
      tone: string;
      directorEnabled: boolean;
      directorEveryN: number;
    };
    toneTemperature: Record<string, number>;
    options: {
      lengths: string[];
      historyLimits: number[];
      tones: string[];
      everyN: number[];
      everyNRange: { min: number; max: number };
    };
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

/** 造一条单聊会话（导演提示挂在 conversation 上）。 */
async function seedConversation(userId: string, label: string) {
  seedSeq += 1;
  const [saved] = await db
    .insert(saveTable)
    .values({ userId, name: `导演测试-${label}-${seedSeq}`, rulesVersion: "test" })
    .returning();
  const [conv] = await db
    .insert(conversation)
    .values({
      userId,
      saveId: saved!.id,
      kind: "direct",
      characterId: `char-${label}-${seedSeq}`,
      characterName: "顾惜珠",
    })
    .returning();
  return { saveId: saved!.id, conversationId: conv!.id };
}

/** 插一条导演提示行（同一会话的未用提示受部分唯一索引约束，一条会话最多一条）。 */
async function insertDirectorNote(input: {
  userId: string;
  saveId: string;
  conversationId: string;
  status?: "unused" | "used" | "voided";
  note?: string;
  triggerSeq?: number;
}) {
  const [row] = await db
    .insert(directorNote)
    .values({
      conversationId: input.conversationId,
      saveId: input.saveId,
      userId: input.userId,
      note: input.note ?? "下一轮试着问问皇上为何迟迟不拨款。",
      status: input.status ?? "unused",
      triggerSeq: input.triggerSeq ?? 1,
    })
    .returning();
  return row!;
}

describe("对话设置默认值", () => {
  it("未设置时返回默认（适中/24/平衡/导演提示开/8 轮），且不写库", async () => {
    const body = await callGet();
    expect(body.ok).toBe(true);
    expect(body.data!.length).toBe("适中");
    expect(body.data!.historyLimit).toBe(24);
    expect(body.data!.tone).toBe("平衡");
    expect(body.data!.directorEnabled).toBe(true);
    expect(body.data!.directorEveryN).toBe(8);
    expect(body.data!.defaults).toEqual({
      length: "适中",
      historyLimit: 24,
      tone: "平衡",
      directorEnabled: true,
      directorEveryN: 8,
    });
    expect(body.data!.options.everyN).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(body.data!.options.everyNRange).toEqual({ min: 4, max: 16 });
    expect(await db.select().from(userChatSetting)).toHaveLength(0);
  });

  it("模块层默认值与温度映射固定：稳重 0.5／平衡 0.7／多变 0.9；默认导演提示开、8 轮", async () => {
    expect(DEFAULT_CHAT_SETTINGS).toEqual({
      length: "适中",
      historyLimit: 24,
      tone: "平衡",
      directorEnabled: true,
      directorEveryN: 8,
    });
    expect(DIRECTOR_EVERY_N_DEFAULT).toBe(8);
    expect(DIRECTOR_EVERY_N_OPTIONS).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(TONE_TEMPERATURE).toEqual({ 稳重: 0.5, 平衡: 0.7, 多变: 0.9 });
    expect(await loadChatSettings(db, userA)).toEqual({
      length: "适中",
      historyLimit: 24,
      tone: "平衡",
      directorEnabled: true,
      directorEveryN: 8,
    });
  });

  it("isDirectorEveryN 只认 4–16 的整数；validateChatSettings 拒绝坏值", () => {
    expect(isDirectorEveryN(4)).toBe(true);
    expect(isDirectorEveryN(8)).toBe(true);
    expect(isDirectorEveryN(16)).toBe(true);
    for (const bad of [3, 17, 0, -1, 8.5, Number.NaN, "8", null, undefined]) {
      expect(isDirectorEveryN(bad)).toBe(false);
    }
    expect(validateChatSettings({ directorEveryN: 3 })).toContain("4–16");
    expect(validateChatSettings({ directorEveryN: 17 })).toContain("4–16");
    expect(validateChatSettings({ directorEnabled: "开" as unknown as boolean })).toContain("开或关");
    expect(
      validateChatSettings({
        length: "适中",
        historyLimit: 24,
        tone: "平衡",
        directorEnabled: true,
        directorEveryN: 8,
      }),
    ).toBeNull();
  });
});

describe("读写与校验", () => {
  it("PUT 五个字段后 GET 返回新值；再次 PUT 覆盖同一行", async () => {
    const saved = await callPut({
      length: "详尽",
      historyLimit: 40,
      tone: "多变",
      directorEnabled: false,
      directorEveryN: 4,
    });
    expect(saved.ok).toBe(true);
    expect(saved.data!.toneTemperature["多变"]).toBe(0.9);
    expect(saved.data).toMatchObject({
      length: "详尽",
      historyLimit: 40,
      tone: "多变",
      directorEnabled: false,
      directorEveryN: 4,
    });
    expect((await callGet()).data).toMatchObject({
      length: "详尽",
      historyLimit: 40,
      tone: "多变",
      directorEnabled: false,
      directorEveryN: 4,
    });

    await callPut({
      length: "简短",
      historyLimit: 12,
      tone: "稳重",
      directorEnabled: true,
      directorEveryN: 16,
    });
    const rows = await db.select().from(userChatSetting);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.length).toBe("简短");
    expect(rows[0]!.historyLimit).toBe(12);
    expect(rows[0]!.tone).toBe("稳重");
    expect(rows[0]!.directorEnabled).toBe(true);
    expect(rows[0]!.directorEveryN).toBe(16);
  });

  it("旧客户端只传三字段：仍可用，且保留已存的导演提示开关/间隔", async () => {
    await callPut({
      length: "详尽",
      historyLimit: 40,
      tone: "多变",
      directorEnabled: false,
      directorEveryN: 12,
    });
    const saved = await callPut({ length: "简短", historyLimit: 12, tone: "稳重" });
    expect(saved.data).toMatchObject({
      length: "简短",
      historyLimit: 12,
      tone: "稳重",
      directorEnabled: false,
      directorEveryN: 12,
    });
    const [row] = await db.select().from(userChatSetting);
    expect(row!.directorEnabled).toBe(false);
    expect(row!.directorEveryN).toBe(12);

    // 全新账号只传三字段：导演提示按默认开/8 落库。
    state.userId = userB;
    await callPut({ length: "适中", historyLimit: 24, tone: "平衡" });
    const bRow = (await db.select().from(userChatSetting)).find((row) => row.userId === userB);
    expect(bRow!.directorEnabled).toBe(true);
    expect(bRow!.directorEveryN).toBe(8);
  });

  it("非法触发间隔（3/17/非整数/字符串）返回 400，且不落库、不作废提示", async () => {
    const seeded = await seedConversation(userA, "非法间隔");
    await insertDirectorNote({ userId: userA, ...seeded });

    await callPut({ directorEveryN: 3 }, 400);
    await callPut({ directorEveryN: 17 }, 400);
    await callPut({ directorEveryN: 8.5 }, 400);
    await callPut({ directorEveryN: "8" }, 400);
    // 关闭开关与非法间隔同传：整单 400，不得保存、也不得作废提示。
    await callPut({ directorEnabled: false, directorEveryN: 3 }, 400);
    expect(await db.select().from(userChatSetting)).toHaveLength(0);
    const [note] = await db.select().from(directorNote);
    expect(note!.status).toBe("unused");
  });

  it("非法开关／篇幅／条数／用词都返回 400，且不落库", async () => {
    await callPut({ directorEnabled: "yes" }, 400);
    await callPut({ directorEnabled: 1 }, 400);
    await callPut({ length: "很长", historyLimit: 24, tone: "平衡" }, 400);
    await callPut({ length: "适中", historyLimit: 30, tone: "平衡" }, 400);
    await callPut({ length: "适中", historyLimit: 24, tone: "随机" }, 400);
    expect(await db.select().from(userChatSetting)).toHaveLength(0);
  });

  it("缺字段、非 JSON 对象、未知字段返回 400", async () => {
    const response = await PUT(
      new Request("http://localhost/api/settings/chat", { method: "PUT", body: "not json" }),
    );
    expect(response.status).toBe(400);
    await callPut({ unknownField: 1 }, 400);
  });
});

describe("关闭导演提示开关：作废未用提示", () => {
  it("同一账号所有 unused 变 voided（保留正文、写 voided_at），used 不动，别的账号不受影响", async () => {
    const first = await seedConversation(userA, "甲");
    const second = await seedConversation(userA, "乙");
    const other = await seedConversation(userB, "丙");
    const unusedFirst = await insertDirectorNote({ userId: userA, ...first, triggerSeq: 1 });
    const unusedSecond = await insertDirectorNote({ userId: userA, ...second, triggerSeq: 1 });
    const used = await insertDirectorNote({
      userId: userA,
      ...first,
      status: "used",
      triggerSeq: 2,
      note: "已用过的旧提示",
    });
    const bNote = await insertDirectorNote({ userId: userB, ...other });
    const usedAtBefore = used.usedAt;

    const saved = await callPut({ directorEnabled: false });
    expect(saved.data!.directorEnabled).toBe(false);

    const rows = await db.select().from(directorNote);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const voidedFirst = byId.get(unusedFirst.id)!;
    const voidedSecond = byId.get(unusedSecond.id)!;
    expect(voidedFirst.status).toBe("voided");
    expect(voidedSecond.status).toBe("voided");
    expect(voidedFirst.voidedAt).not.toBeNull();
    expect(voidedSecond.voidedAt).not.toBeNull();
    // 正文保留（作废不是删除）
    expect(voidedFirst.note).toBe(unusedFirst.note);
    // used 行不被改写
    const usedRow = byId.get(used.id)!;
    expect(usedRow.status).toBe("used");
    expect(usedRow.voidedAt).toBeNull();
    expect(usedRow.usedAt?.getTime()).toBe(usedAtBefore?.getTime());
    // 账号隔离：B 的未用提示仍是 unused
    expect(byId.get(bNote.id)!.status).toBe("unused");

    // 重新打开开关不会把已作废提示复活
    await callPut({ directorEnabled: true });
    const afterReopen = await db.select().from(directorNote);
    expect(afterReopen.filter((row) => row.userId === userA && row.status === "unused")).toHaveLength(0);
    expect(afterReopen.filter((row) => row.userId === userA && row.status === "voided")).toHaveLength(2);
  });
});

describe("账号隔离：A 读不到也改不了 B 的设置", () => {
  it("A 保存后 B 仍是默认；B 保存不影响 A；导演提示字段同样隔离", async () => {
    await callPut({
      length: "详尽",
      historyLimit: 40,
      tone: "多变",
      directorEnabled: false,
      directorEveryN: 16,
    });
    state.userId = userB;
    const bDefault = await callGet();
    expect(bDefault.data).toMatchObject({
      length: "适中",
      historyLimit: 24,
      tone: "平衡",
      directorEnabled: true,
      directorEveryN: 8,
    });

    await callPut({
      length: "简短",
      historyLimit: 12,
      tone: "稳重",
      directorEnabled: true,
      directorEveryN: 4,
    });
    state.userId = userA;
    const a = await callGet();
    expect(a.data).toMatchObject({
      length: "详尽",
      historyLimit: 40,
      tone: "多变",
      directorEnabled: false,
      directorEveryN: 16,
    });

    const rows = await db.select().from(userChatSetting);
    expect(rows).toHaveLength(2);
  });
});
