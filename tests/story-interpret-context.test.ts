import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { runTask } from "@/ai/runTask";
import * as schema from "@/db/schema";
import { appUser, conversation, meetingSummary, message, resolutionDraft, save, saveFile } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { createOralDecreeDraft } from "@/lib/workflow/draft";
import { createMeetingResolutionDecreeDraft } from "@/lib/workflow/meeting-decree-draft";
import { loadStoryInterpretContext } from "@/lib/workflow/story-interpret-context";
import { createSummonOralDecreeDraft } from "@/lib/workflow/summon-draft";

const client = new PGlite();
const db = drizzle(client, { schema });
beforeAll(async () => { await migrate(db, { migrationsFolder: "drizzle" }); });
afterAll(async () => { await client.close(); });

async function fixture(world: unknown = {
  turn: 9, date: "嘉靖元年四月上旬", zh: { cash: 98765.4 },
  cos: { list: [{ id: "C01", name: "本档粮行", val: 87654.3 }] },
}) {
  const [user] = await db.insert(appUser).values({ email: `${randomUUID()}@example.com` }).returning();
  const [row] = await db.insert(save).values({
    userId: user!.id, name: "口谕商号上下文测试", rulesVersion: "v1.3-z6-210cda4", version: 7,
  }).returning();
  if (world !== null) {
    await db.transaction(async (tx) => writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify(world)),
      "log.md": Buffer.from("本档起居注保持原样"),
      "portraits/测试.bin": Buffer.from([1, 2, 3]),
    }));
  }
  return { saveId: row!.id, userId: user!.id };
}

async function snapshot(saveId: string) {
  return {
    saves: await db.select().from(save).where(eq(save.id, saveId)),
    files: await db.select().from(saveFile).where(eq(saveFile.saveId, saveId)),
    worlds: await db.select().from(schema.worldState).where(eq(schema.worldState.saveId, saveId)),
  };
}

describe("当前存档口谕上下文只读加载", () => {
  it("按用户与存档隔离，只返回当前存档商号编号及名称", async () => {
    const a = await fixture();
    const b = await fixture({ cos: { list: [{ id: "C02", name: "别档商号" }] } });
    const aOtherSave = await db.insert(save).values({
      userId: a.userId, name: "同用户另档", rulesVersion: "v1.3-z6-210cda4",
    }).returning();
    await db.transaction(async (tx) => writeDir(tx, aOtherSave[0]!.id, {
      "world.json": Buffer.from(JSON.stringify({ cos: { list: [{ id: "C03", name: "同用户别档商号" }] } })),
    }));
    const before = await snapshot(a.saveId);
    expect(await loadStoryInterpretContext(db, a.saveId, a.userId)).toEqual({
      cos: { list: [{ id: "C01", name: "本档粮行" }] },
    });
    expect(await loadStoryInterpretContext(db, b.saveId, a.userId)).toEqual({ cos: null });
    expect(await loadStoryInterpretContext(db, a.saveId, b.userId)).toEqual({ cos: null });
    expect(await loadStoryInterpretContext(db, aOtherSave[0]!.id, a.userId)).toEqual({
      cos: { list: [{ id: "C03", name: "同用户别档商号" }] },
    });
    expect(await snapshot(a.saveId)).toEqual(before);
  });

  it.each([
    { name: "缺少世界文件", world: null, expected: { cos: null } },
    { name: "未开启商号", world: { zh: {} }, expected: { cos: null } },
    { name: "已开启但名册为空", world: { cos: { list: [] } }, expected: { cos: { list: [] } } },
  ])("$name 时不编造名册", async ({ world, expected }) => {
    const f = await fixture(world);
    expect(await loadStoryInterpretContext(db, f.saveId, f.userId)).toEqual(expected);
  });

  it("世界原文不可解析时禁用商号上下文，不阻断原有文字起草", async () => {
    const f = await fixture();
    await db.update(saveFile).set({ content: Buffer.from("world") })
      .where(and(eq(saveFile.saveId, f.saveId), eq(saveFile.path, "world.json")));
    expect(await loadStoryInterpretContext(db, f.saveId, f.userId)).toEqual({ cos: null });
  });
});

describe("真实口谕入口注入商号上下文，模型返回使用固定桩", () => {
  it.each([
    { name: "单条口谕", mode: "single_message", enabled: true },
    { name: "整段召见", mode: "summon", enabled: true },
    { name: "会议成谕", mode: "meeting", enabled: true },
    { name: "单条口谕未开启", mode: "single_message", enabled: false },
    { name: "整段召见未开启", mode: "summon", enabled: false },
    { name: "会议成谕未开启", mode: "meeting", enabled: false },
  ])("$name：提示词使用当前存档且世界与版本不变", async ({ mode, enabled }) => {
    const f = enabled ? await fixture() : await fixture({ turn: 9, zh: {} });
    const speech = "命总会入股本档粮行10%";
    const proposal = enabled ? {
      kind: "edict_org", org: "zonghui", op: "co_invest", params: { coId: "C01", pct: 10 },
    } : null;
    const runner = vi.fn<typeof runTask>().mockResolvedValue({
      text: JSON.stringify({
        title: "商号经营口谕", detectedIntentType: "oral_edict", sufficient: true,
        oracleText: speech, actionPayload: { summary: speech, proposal },
      }),
      model: "合成模型桩", providerName: "本地合成", fallback: false,
      inputTokens: null, outputTokens: null, ms: 0,
    });
    const [conv] = await db.insert(conversation).values({
      ...f, kind: mode === "meeting" ? "meeting" : "direct",
      characterId: mode === "meeting" ? null : "总会主办",
      characterName: mode === "meeting" ? null : "总会主办",
      title: mode === "meeting" ? "商号经营" : null, status: "active", summonNo: 1,
    }).returning();
    const before = await snapshot(f.saveId);
    const options = { ...f, runTask: runner, routeAvailability: async () => "configured" as const };
    let result;
    if (mode === "meeting") {
      const [summary] = await db.insert(meetingSummary).values({ ...f, meetingId: conv!.id }).returning();
      const [resolution] = await db.insert(resolutionDraft).values({
        ...f, meetingId: conv!.id, summaryId: summary!.id, candidateId: "商号决议",
        title: "商号入股", body: speech, version: 1,
      }).returning();
      result = await createMeetingResolutionDecreeDraft(db, {
        ...options, meetingId: conv!.id, resolutionId: resolution!.id,
      });
    } else {
      const [msg] = await db.insert(message).values({
        ...f, conversationId: conv!.id, role: "player", body: speech,
        seq: 1, roundNo: 1, summonNo: 1, status: "done", idempotencyKey: randomUUID(),
      }).returning();
      const directOptions = { ...options, conversationId: conv!.id, characterId: "总会主办" };
      result = mode === "summon"
        ? await createSummonOralDecreeDraft(db, directOptions)
        : await createOralDecreeDraft(db, { ...directOptions, sourceMessageId: msg!.id });
    }
    expect(runner).toHaveBeenCalledTimes(1);
    const input = runner.mock.calls[0]![0];
    expect(input.taskKey).toBe("story_interpret");
    expect(input.user).toContain(speech);
    if (enabled) {
      expect(input.user).toContain('[{"id":"C01","name":"本档粮行"}]');
      expect(input.user).toContain("- co_invest（");
      expect(input.user).toContain("- co_divest（");
    } else {
      expect(input.user).not.toContain("【当前存档商号名称对应表");
      expect(input.user).not.toContain("- co_invest（");
      expect(input.user).toContain("禁止输出 co_invest、co_divest");
    }
    expect(input.user).not.toContain("98765.4");
    expect(input.user).not.toContain("87654.3");
    expect(result.actionPayload).toMatchObject({ proposal });
    expect(await snapshot(f.saveId)).toEqual(before);
  });
});
