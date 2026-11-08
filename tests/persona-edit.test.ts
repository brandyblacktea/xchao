import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, userId: "" }));
vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...await original<typeof import("@/lib/api")>(),
  apiUser: async () => ({ user: { id: state.userId } }),
}));

import { DELETE, GET, PUT } from "@/app/api/saves/[id]/characters/[characterId]/persona/route";
import * as schema from "@/db/schema";
import { appUser, conversation, message, npcCard, save, saveFile } from "@/db/schema";
import { loadNpcPersona } from "@/lib/chat/persona";
import { seedOrgExt } from "@/lib/org/seed";
import { buildMeetingSpeechPrompt } from "@/prompts/meeting";
import { buildNpcChatPrompt } from "@/prompts/npc-chat";

/**
 * 角色人设编辑（SPEC §4.9「角色人设可改」，产品决策 2026-10-31 第二部分）。
 *
 * 钉住六件事：
 * 1. 默认读全局卡、首次编辑只写本存档卡；另一存档与全局卡不动，恢复默认回到全局卡；
 * 2. 编辑后单聊与会议的下一次提示词都带上新的个性、行事风格与口吻（只测提示词组装，不调模型）；
 * 3. 跨用户读写 404、超长字段 400、`expectedUpdatedAt` 不符 409；
 * 4. 编辑不改 `save.version`、world 与召见轮数（不推进回合、不产生会话/消息）；
 * 5. 迁移 0009 在空库与已有角色卡的库上都能跑。
 */

const TEST_WORLD = {
  turn: 3,
  date: "嘉靖元年三月中旬",
  roster: [
    { name: "顾惜珠", post: "户部", fac: "neige", org: "朝廷", fen: "钱粮", since: 0 },
    { name: "秦惊鸿", post: "兵部", fac: "neige", org: "朝廷", fen: "兵部", since: 0 },
  ],
};

interface Fixture {
  userA: string;
  userB: string;
  saveA: string;
  saveB: string;
  saveOther: string;
}

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

/** 造一份「世界 + 存档」；旧档用 world.roster，不依赖引擎默认名册。 */
async function makeSave(
  db: PgliteDatabase<typeof schema>,
  userId: string,
  name: string,
  worldData: Record<string, unknown> = TEST_WORLD,
): Promise<string> {
  const [row] = await db.insert(save).values({ userId, name, rulesVersion: "test" }).returning();
  const world = Buffer.from(JSON.stringify(worldData), "utf8");
  await db.insert(saveFile).values({
    saveId: row!.id,
    path: "world.json",
    content: world,
    size: world.byteLength,
    sha256: "world-sha",
  });
  return row!.id;
}

const mainClient = new PGlite();
const mainDb = drizzle(mainClient, { schema });
let fx: Fixture;

beforeAll(async () => {
  state.db = mainDb;
  await migrate(mainDb, { migrationsFolder: "drizzle" });
  const [userA] = await mainDb.insert(appUser).values({ email: "persona-a@test.invalid" }).returning();
  const [userB] = await mainDb.insert(appUser).values({ email: "persona-b@test.invalid" }).returning();
  fx = {
    userA: userA!.id,
    userB: userB!.id,
    saveA: await makeSave(mainDb, userA!.id, "甲档"),
    saveB: await makeSave(mainDb, userA!.id, "乙档"),
    saveOther: await makeSave(mainDb, userB!.id, "他人档"),
  };
}, 60_000);

afterAll(async () => {
  await mainClient.close();
});

/** 每个用例都从同一份全局默认卡出发。 */
beforeEach(async () => {
  state.userId = fx.userA;
  await mainDb.delete(message);
  await mainDb.delete(conversation);
  await mainDb.delete(npcCard);
  await mainDb.insert(npcCard).values({
    saveId: null,
    name: "顾惜珠",
    persona: "全局个性：谨慎寡言",
    conduct: "全局行事：凡事先请旨",
    voice: "全局口吻：简洁克制",
    selfRef: "臣",
    examples: ["全局示例：臣以为尚需复核。"],
  });
});

function routeParams(saveId: string, characterId: string) {
  return { params: Promise.resolve({ id: saveId, characterId }) };
}

interface PersonaResponse {
  ok: boolean;
  error?: string;
  data?: {
    saveId: string;
    characterId: string | null;
    name: string;
    persona: string | null;
    conduct: string | null;
    voice: string | null;
    selfRef: string | null;
    examples: string[];
    scale: string | null;
    scaleNote: string | null;
    customized: boolean;
    updatedAt: string | null;
    defaults: {
      persona: string | null;
      conduct: string | null;
      voice: string | null;
      selfRef: string | null;
      examples: string[];
      scale: string | null;
      scaleNote: string | null;
    };
  };
}

async function callGet(saveId: string, characterId = "顾惜珠"): Promise<PersonaResponse> {
  const response = await GET(new Request("http://localhost/api/persona"), routeParams(saveId, characterId));
  expect(response.status).toBe(200);
  return (await response.json()) as PersonaResponse;
}

async function callPut(
  saveId: string,
  body: Record<string, unknown>,
  options: { characterId?: string; status?: number } = {},
): Promise<PersonaResponse> {
  const response = await PUT(
    new Request("http://localhost/api/persona", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    routeParams(saveId, options.characterId ?? "顾惜珠"),
  );
  expect(response.status).toBe(options.status ?? 200);
  return (await response.json()) as PersonaResponse;
}

async function callDelete(saveId: string, options: { characterId?: string; status?: number } = {}): Promise<PersonaResponse> {
  const response = await DELETE(
    new Request("http://localhost/api/persona", { method: "DELETE" }),
    routeParams(saveId, options.characterId ?? "顾惜珠"),
  );
  expect(response.status).toBe(options.status ?? 200);
  return (await response.json()) as PersonaResponse;
}

async function saveCards(saveId: string) {
  return mainDb.select().from(npcCard).where(eq(npcCard.saveId, saveId));
}

async function globalCards() {
  return mainDb.select().from(npcCard).where(sql`${npcCard.saveId} is null`);
}

describe("读取与首次编辑：默认走全局卡，只写本存档", () => {
  it("GET 默认：没有本存档卡时返回全局卡并标记未自定义", async () => {
    const body = await callGet(fx.saveA);
    expect(body.ok).toBe(true);
    expect(body.data!.persona).toBe("全局个性：谨慎寡言");
    expect(body.data!.conduct).toBe("全局行事：凡事先请旨");
    expect(body.data!.voice).toBe("全局口吻：简洁克制");
    expect(body.data!.customized).toBe(false);
    expect(body.data!.updatedAt).toBeTruthy();
    expect(body.data!.defaults.persona).toBe("全局个性：谨慎寡言");
    expect(await saveCards(fx.saveA)).toHaveLength(0);
  });

  it("连续编辑三次：每次用上一次返回的 updatedAt，全部成功", async () => {
    let snapshot = await callGet(fx.saveA);
    expect(snapshot.data!.customized).toBe(false);
    for (let round = 1; round <= 3; round += 1) {
      const saved = await callPut(fx.saveA, {
        persona: `第 ${round} 次编辑`,
        expectedUpdatedAt: snapshot.data!.updatedAt,
      });
      expect(saved.ok).toBe(true);
      expect(saved.data!.customized).toBe(true);
      expect(saved.data!.persona).toBe(`第 ${round} 次编辑`);
      expect(saved.data!.updatedAt).toBeTruthy();
      snapshot = saved;
    }
    const cards = await saveCards(fx.saveA);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.persona).toBe("第 3 次编辑");
  });

  it("PUT 首次编辑从全局卡复制一份：只改提供的字段，其余沿用全局", async () => {
    const before = await callGet(fx.saveA);
    const body = await callPut(fx.saveA, {
      persona: "本档个性：多疑而念旧",
      expectedUpdatedAt: before.data!.updatedAt,
    });
    expect(body.ok).toBe(true);
    expect(body.data!.customized).toBe(true);
    expect(body.data!.persona).toBe("本档个性：多疑而念旧");
    // 未提供的字段来自全局卡副本。
    expect(body.data!.conduct).toBe("全局行事：凡事先请旨");
    expect(body.data!.voice).toBe("全局口吻：简洁克制");

    const cards = await saveCards(fx.saveA);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.persona).toBe("本档个性：多疑而念旧");
    // 全局卡一个字段都没动。
    const globals = await globalCards();
    expect(globals).toHaveLength(1);
    expect(globals[0]!.persona).toBe("全局个性：谨慎寡言");
    expect(globals[0]!.conduct).toBe("全局行事：凡事先请旨");
  });

  it("没有全局卡时 GET 为空值；首次编辑 expectedUpdatedAt=null 可以建立本存档卡", async () => {
    await mainDb.delete(npcCard);
    const empty = await callGet(fx.saveA);
    expect(empty.data!.customized).toBe(false);
    expect(empty.data!.persona).toBeNull();
    expect(empty.data!.updatedAt).toBeNull();

    const created = await callPut(fx.saveA, { persona: "从零开始的人设", expectedUpdatedAt: null });
    expect(created.ok).toBe(true);
    expect(created.data!.customized).toBe(true);
    expect(created.data!.persona).toBe("从零开始的人设");
    expect(created.data!.conduct).toBeNull();
  });

  it("characterId 接受稳定人物 ID（启用组织扩展的存档），写入仍按姓名角色卡", async () => {
    const roster = [
      { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "钱粮", since: 0 },
      { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "兵部", since: 0 },
    ];
    const { ext } = seedOrgExt("persona-ext-save", roster);
    const extSaveId = await makeSave(mainDb, fx.userA, "扩展档", {
      ...TEST_WORLD,
      roster,
      org_ext: ext,
    });
    const gu = ext.characters.find((character) => character.engineName === "顾惜珠")!;

    const read = await callGet(extSaveId, gu.id);
    expect(read.data!.name).toBe("顾惜珠");
    expect(read.data!.characterId).toBe(gu.id);
    const before = read.data!.updatedAt;
    const saved = await callPut(extSaveId, { persona: "稳定 ID 写入", expectedUpdatedAt: before }, { characterId: gu.id });
    expect(saved.ok).toBe(true);
    expect(saved.data!.persona).toBe("稳定 ID 写入");
    const cards = await saveCards(extSaveId);
    expect(cards[0]!.name).toBe("顾惜珠");
  });
});

describe("编辑后的提示词：单聊与会议都生效（不调模型）", () => {
  it("单聊提示词包含新个性、行事风格与口吻，且「行事」在「口吻」之后", async () => {
    const before = await callGet(fx.saveA);
    await callPut(fx.saveA, {
      persona: "新个性：多疑而念旧，护短",
      conduct: "新行事：敢言，先斩后奏",
      voice: "新口吻：冷峭简短",
      expectedUpdatedAt: before.data!.updatedAt,
    });

    const persona = await loadNpcPersona(mainDb, fx.saveA, "顾惜珠");
    const prompt = buildNpcChatPrompt({
      persona,
      posts: [],
      powers: [],
      history: [],
      date: "嘉靖元年三月中旬",
      turn: 3,
    });
    expect(prompt.system).toContain("人设：新个性：多疑而念旧，护短");
    expect(prompt.system).toContain("行事：新行事：敢言，先斩后奏");
    expect(prompt.system).toContain("口吻：新口吻：冷峭简短");
    expect(prompt.system.indexOf("口吻：")).toBeLessThan(prompt.system.indexOf("行事："));
  });

  it("会议提示词同样包含新个性、行事风格与口吻", async () => {
    const before = await callGet(fx.saveA);
    await callPut(fx.saveA, {
      persona: "会议个性：谨慎到固执",
      conduct: "会议行事：凡事请旨",
      voice: "会议口吻：迂缓",
      expectedUpdatedAt: before.data!.updatedAt,
    });

    const persona = await loadNpcPersona(mainDb, fx.saveA, "顾惜珠");
    const prompt = buildMeetingSpeechPrompt({
      persona,
      posts: [],
      powers: [],
      unconfigured: [],
      conflicts: [],
      topic: "东南倭患与军饷",
      agenda: null,
      participants: [{ name: "顾惜珠", post: "户部" }],
      history: [],
      roundNo: 1,
      date: "嘉靖元年三月中旬",
      turn: 3,
    });
    expect(prompt.system).toContain("人设：会议个性：谨慎到固执");
    expect(prompt.system).toContain("行事：会议行事：凡事请旨");
    expect(prompt.system).toContain("口吻：会议口吻：迂缓");
  });
});

describe("只改本存档；恢复默认回到全局卡", () => {
  it("编辑甲档后，乙档与全局卡都不变", async () => {
    const beforeA = await callGet(fx.saveA);
    await callPut(fx.saveA, {
      persona: "甲档专属个性",
      conduct: "甲档专属行事",
      voice: "甲档专属口吻",
      selfRef: "臣妾",
      examples: ["甲档示例一", "甲档示例二"],
      expectedUpdatedAt: beforeA.data!.updatedAt,
    });

    const other = await callGet(fx.saveB);
    expect(other.data!.customized).toBe(false);
    expect(other.data!.persona).toBe("全局个性：谨慎寡言");
    expect(other.data!.conduct).toBe("全局行事：凡事先请旨");
    expect(other.data!.examples).toEqual(["全局示例：臣以为尚需复核。"]);

    const globals = await globalCards();
    expect(globals[0]!.persona).toBe("全局个性：谨慎寡言");
    expect(globals[0]!.conduct).toBe("全局行事：凡事先请旨");
    expect(await saveCards(fx.saveB)).toHaveLength(0);
  });

  it("恢复默认：DELETE 删掉本存档卡，GET 回到全局卡", async () => {
    const before = await callGet(fx.saveA);
    await callPut(fx.saveA, { persona: "临时个性", expectedUpdatedAt: before.data!.updatedAt });
    expect(await saveCards(fx.saveA)).toHaveLength(1);

    const reset = await callDelete(fx.saveA);
    expect(reset.ok).toBe(true);
    expect(reset.data!.customized).toBe(false);
    expect(reset.data!.persona).toBe("全局个性：谨慎寡言");
    expect(await saveCards(fx.saveA)).toHaveLength(0);

    const after = await callGet(fx.saveA);
    expect(after.data!.customized).toBe(false);
    expect(after.data!.conduct).toBe("全局行事：凡事先请旨");
  });
});

describe("边界：跨用户 404、超长 400、并发 409", () => {
  it("跨用户读取、写入与恢复默认一律 404", async () => {
    state.userId = fx.userB;
    const responseGet = await GET(new Request("http://localhost/api/persona"), routeParams(fx.saveA, "顾惜珠"));
    expect(responseGet.status).toBe(404);

    const before = await callGet(fx.saveOther);
    const responsePut = await PUT(
      new Request("http://localhost/api/persona", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ persona: "越权写入", expectedUpdatedAt: before.data!.updatedAt }),
      }),
      routeParams(fx.saveA, "顾惜珠"),
    );
    expect(responsePut.status).toBe(404);

    const responseDelete = await DELETE(
      new Request("http://localhost/api/persona", { method: "DELETE" }),
      routeParams(fx.saveA, "顾惜珠"),
    );
    expect(responseDelete.status).toBe(404);
    expect(await saveCards(fx.saveA)).toHaveLength(0);
  });

  it("超长字段、超过 4 组示例与缺少 expectedUpdatedAt 都返回 400", async () => {
    const before = await callGet(fx.saveA);
    const expected = before.data!.updatedAt;

    const cases: Record<string, unknown>[] = [
      { persona: "字".repeat(2001), expectedUpdatedAt: expected },
      { conduct: "字".repeat(1001), expectedUpdatedAt: expected },
      { voice: "字".repeat(501), expectedUpdatedAt: expected },
      { selfRef: "字".repeat(51), expectedUpdatedAt: expected },
      { examples: ["一", "二", "三", "四", "五"], expectedUpdatedAt: expected },
      { examples: ["字".repeat(301)], expectedUpdatedAt: expected },
      { persona: "没有时间戳" },
    ];
    for (const body of cases) {
      const failed = await callPut(fx.saveA, body, { status: 400 });
      expect(failed.ok).toBe(false);
    }
    expect(await saveCards(fx.saveA)).toHaveLength(0);
  });

  it("expectedUpdatedAt 不符返回 409（不含并发首次编辑）", async () => {
    const before = await callGet(fx.saveA);
    const stale = "2000-01-01T00:00:00.000Z";
    const failed = await callPut(fx.saveA, { persona: "想覆盖", expectedUpdatedAt: stale }, { status: 409 });
    expect(failed.ok).toBe(false);

    const saved = await callPut(fx.saveA, { persona: "第一次保存", expectedUpdatedAt: before.data!.updatedAt });
    expect(saved.ok).toBe(true);
    // 用旧时间戳再写一次 → 409，不静默覆盖。
    const conflict = await callPut(fx.saveA, { persona: "第二次覆盖", expectedUpdatedAt: before.data!.updatedAt }, { status: 409 });
    expect(conflict.ok).toBe(false);
    const cards = await saveCards(fx.saveA);
    expect(cards[0]!.persona).toBe("第一次保存");
  });

  it("并发首次编辑：后到的一次返回 409，不产生第二张卡", async () => {
    const before = await callGet(fx.saveA);
    const first = await callPut(fx.saveA, { persona: "先到", expectedUpdatedAt: before.data!.updatedAt });
    expect(first.ok).toBe(true);
    const second = await callPut(fx.saveA, { persona: "后到", expectedUpdatedAt: before.data!.updatedAt }, { status: 409 });
    expect(second.ok).toBe(false);
    const cards = await saveCards(fx.saveA);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.persona).toBe("先到");
  });
});

describe("编辑不动世界与玩法", () => {
  it("编辑不改 save.version、world 字节与召见轮数", async () => {
    const [convo] = await mainDb
      .insert(conversation)
      .values({ userId: fx.userA, saveId: fx.saveA, kind: "direct", characterId: "顾惜珠", characterName: "顾惜珠", summonNo: 2 })
      .returning();
    const [beforeSave] = await mainDb.select().from(save).where(eq(save.id, fx.saveA));
    const [beforeWorld] = await mainDb.select().from(saveFile).where(eq(saveFile.saveId, fx.saveA));
    const before = await callGet(fx.saveA);

    await callPut(fx.saveA, {
      persona: "编辑后个性",
      conduct: "编辑后行事",
      voice: "编辑后口吻",
      expectedUpdatedAt: before.data!.updatedAt,
    });

    const [afterSave] = await mainDb.select().from(save).where(eq(save.id, fx.saveA));
    const [afterWorld] = await mainDb.select().from(saveFile).where(eq(saveFile.saveId, fx.saveA));
    const [afterConvo] = await mainDb.select().from(conversation).where(eq(conversation.id, convo!.id));

    expect(afterSave!.version).toBe(beforeSave!.version);
    expect(Buffer.from(afterWorld!.content).equals(Buffer.from(beforeWorld!.content))).toBe(true);
    expect(afterConvo!.summonNo).toBe(2);
    expect(afterConvo!.version).toBe(convo!.version);
    // 不新增会话/消息。
    expect(await mainDb.select().from(conversation)).toHaveLength(1);
    expect(await mainDb.select().from(message)).toHaveLength(0);
  });
});

/** 造一个只含 `0000`–`prefix` 的迁移目录（参考既有迁移测试）。 */
async function migrationsUpto(prefix: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xchao-persona-mig-"));
  await cp(path.join(process.cwd(), "drizzle", "meta"), path.join(dir, "meta"), { recursive: true });
  for (const file of await readdir(path.join(process.cwd(), "drizzle"))) {
    const match = /^(\d{4})_.*\.sql$/.exec(file);
    if (match && Number(match[1]) <= prefix) await cp(path.join(process.cwd(), "drizzle", file), path.join(dir, file));
  }
  const journalPath = path.join(dir, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((entry) => Number(entry.tag.slice(0, 4)) <= prefix);
  await writeFile(journalPath, JSON.stringify(journal));
  return dir;
}

describe("迁移 0009：空库与已有数据的库都能跑", () => {
  it("空库跑完全部迁移后，npc_card 有可空的 conduct 列", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    const result = await db.execute<{ column_name: string; is_nullable: string; data_type: string }>(
      sql`select column_name, is_nullable, data_type from information_schema.columns
          where table_name = 'npc_card' and column_name = 'conduct'`,
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.is_nullable).toBe("YES");
    expect(result.rows[0]!.data_type).toBe("text");
  }, 60_000);

  it("已有数据的库升级 0009：旧角色卡保留，conduct 为 null", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: await migrationsUpto(8) });

    const [user] = await db.insert(appUser).values({ email: "persona-mig@test.invalid" }).returning();
    const [saveRow] = (
      await db.execute<{ id: string }>(
        sql`insert into "save" ("user_id", "name", "rules_version") values (${user!.id}::uuid, '旧档', 'test') returning "id"`,
      )
    ).rows;
    // 用旧列名直接插（此时 schema 里的 conduct 列还没迁进来，不能走 drizzle 的 insert）。
    await db.execute(sql`insert into npc_card (save_id, name, persona, voice, self_ref, examples)
      values (null, '顾惜珠', '旧全局人设', '旧全局口吻', '臣', '["旧示例"]'::jsonb)`);
    await db.execute(sql`insert into npc_card (save_id, name, persona)
      values (${saveRow!.id}::uuid, '顾惜珠', '旧档人设')`);

    await migrate(db, { migrationsFolder: "drizzle" });

    const rows = await db.select().from(npcCard).orderBy(npcCard.id);
    expect(rows).toHaveLength(2);
    const global = rows.find((row) => row.saveId === null)!;
    const scoped = rows.find((row) => row.saveId === saveRow!.id)!;
    expect(global.persona).toBe("旧全局人设");
    expect(global.voice).toBe("旧全局口吻");
    expect(global.conduct).toBeNull();
    expect(global.examples).toEqual(["旧示例"]);
    expect(scoped.persona).toBe("旧档人设");
    expect(scoped.conduct).toBeNull();
  }, 60_000);
});


/**
 * 角色尺度（SPEC §3.7／§4.9，产品决策 2026-10-31 第一节）。
 *
 * 钉住：空=含蓄；四档各自进提示词；自定义描述原样出现且两条底线紧随其后；
 * 会议按含蓄封顶；300 字上限；恢复默认清空；A 存档不影响 B 存档。
 */
describe("角色尺度：四档、自定义描述与会议封顶", () => {
  it("GET 默认：尺度为空（按含蓄处理），恢复默认后两列为空", async () => {
    const before = await callGet(fx.saveA);
    expect(before.data!.scale).toBeNull();
    expect(before.data!.scaleNote).toBeNull();
    expect(before.data!.defaults.scale).toBeNull();

    const saved = await callPut(fx.saveA, {
      scale: "亲密",
      scaleNote: "这条在非自定义档不会使用",
      expectedUpdatedAt: before.data!.updatedAt,
    });
    expect(saved.ok).toBe(true);
    expect(saved.data!.scale).toBe("亲密");

    const reset = await callDelete(fx.saveA);
    expect(reset.data!.scale).toBeNull();
    expect(reset.data!.scaleNote).toBeNull();
    expect(await saveCards(fx.saveA)).toHaveLength(0);
  });

  it("四档各自写入单聊提示词；自定义描述原样出现且两条底线紧随其后", async () => {
    const before = await callGet(fx.saveA);
    const note = "只在私下相处时亲昵，不当众失态。";
    const saved = await callPut(fx.saveA, {
      scale: "自定义",
      scaleNote: note,
      expectedUpdatedAt: before.data!.updatedAt,
    });
    expect(saved.data!.scaleNote).toBe(note);

    const persona = await loadNpcPersona(mainDb, fx.saveA, "顾惜珠");
    const prompt = buildNpcChatPrompt({
      persona,
      posts: [],
      powers: [],
      history: [],
      date: "嘉靖元年三月中旬",
      turn: 3,
    });
    expect(prompt.system).toContain("内容尺度：自定义");
    expect(prompt.system).toContain(`【尺度说明】${note}`);
    const at = prompt.system.indexOf(note);
    const adult = prompt.system.indexOf("所有角色一律按成年人对待，不涉及未成年人");
    const politics = prompt.system.indexOf("不影射现实政治人物");
    expect(adult).toBeGreaterThan(at);
    expect(politics).toBeGreaterThan(adult);

    for (const scale of ["庄重", "含蓄", "亲密"] as const) {
      const current = await callGet(fx.saveA);
      await callPut(fx.saveA, { scale, scaleNote: null, expectedUpdatedAt: current.data!.updatedAt });
      const p = await loadNpcPersona(mainDb, fx.saveA, "顾惜珠");
      const built = buildNpcChatPrompt({ persona: p, posts: [], powers: [], history: [] });
      expect(built.system).toContain(`内容尺度：${scale}`);
      expect(built.system).toContain("所有角色一律按成年人对待，不涉及未成年人");
      expect(built.system).toContain("不影射现实政治人物");
    }
  });

  it("会议里亲密与自定义按含蓄封顶，自定义描述不出现", async () => {
    const before = await callGet(fx.saveA);
    const note = "私下可以亲昵。";
    await callPut(fx.saveA, {
      scale: "自定义",
      scaleNote: note,
      expectedUpdatedAt: before.data!.updatedAt,
    });
    const persona = await loadNpcPersona(mainDb, fx.saveA, "顾惜珠");
    const prompt = buildMeetingSpeechPrompt({
      persona,
      posts: [],
      powers: [],
      unconfigured: [],
      conflicts: [],
      topic: "廷议",
      agenda: null,
      participants: [{ name: "顾惜珠", post: "户部" }],
      history: [],
      roundNo: 1,
    });
    expect(prompt.system).toContain("内容尺度：含蓄");
    expect(prompt.system).not.toContain("内容尺度：自定义");
    expect(prompt.system).not.toContain(note);
    expect(prompt.system).not.toContain("【尺度说明】");
  });

  it("scaleNote 超过 300 字返回 400；非法 scale 返回 400", async () => {
    const before = await callGet(fx.saveA);
    await callPut(
      fx.saveA,
      { scale: "自定义", scaleNote: "字".repeat(301), expectedUpdatedAt: before.data!.updatedAt },
      { status: 400 },
    );
    const latest = await callGet(fx.saveA);
    await callPut(
      fx.saveA,
      { scale: "很亲密", expectedUpdatedAt: latest.data!.updatedAt },
      { status: 400 },
    );
  });

  it("A 存档的尺度不影响 B 存档（各自本存档卡）", async () => {
    const beforeA = await callGet(fx.saveA);
    await callPut(fx.saveA, { scale: "亲密", expectedUpdatedAt: beforeA.data!.updatedAt });
    const b = await callGet(fx.saveB);
    expect(b.data!.customized).toBe(false);
    expect(b.data!.scale).toBeNull();
    expect(await saveCards(fx.saveB)).toHaveLength(0);
  });
});

describe("迁移 0010：user_chat_setting 与 npc_card.scale／scale_note", () => {
  it("空库跑完全部迁移后，表与列存在且约束生效", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });

    const settingsCols = await db.execute<{ column_name: string }>(
      sql`select column_name from information_schema.columns where table_name = 'user_chat_setting' order by ordinal_position`,
    );
    expect(settingsCols.rows.map((row) => row.column_name)).toEqual([
      "user_id",
      "length",
      "history_limit",
      "tone",
      "updated_at",
      "director_enabled",
      "director_every_n",
    ]);
    const scaleCols = await db.execute<{ column_name: string; is_nullable: string }>(
      sql`select column_name, is_nullable from information_schema.columns
          where table_name = 'npc_card' and column_name in ('scale','scale_note') order by column_name`,
    );
    expect(scaleCols.rows.map((row) => row.column_name)).toEqual(["scale", "scale_note"]);
    expect(scaleCols.rows.every((row) => row.is_nullable === "YES")).toBe(true);

    const [user] = await db.insert(appUser).values({ email: "chat-setting-mig@test.invalid" }).returning();
    await expect(
      db.execute(sql`insert into user_chat_setting (user_id, length) values (${user!.id}::uuid, '超长')`),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`insert into user_chat_setting (user_id, history_limit) values (${user!.id}::uuid, 30)`),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`insert into user_chat_setting (user_id, tone) values (${user!.id}::uuid, '随机')`),
    ).rejects.toThrow();
    // 0013：导演提示开关默认开、间隔默认 8；非法间隔被 CHECK 拒绝。
    const [setting] = await db
      .insert(schema.userChatSetting)
      .values({ userId: user!.id })
      .returning();
    expect(setting!.directorEnabled).toBe(true);
    expect(setting!.directorEveryN).toBe(8);
    await expect(
      db.execute(sql`update user_chat_setting set director_every_n = 3 where user_id = ${user!.id}::uuid`),
    ).rejects.toThrow();
  }, 60_000);

  it("已有数据的库升级 0010：旧角色卡保留，scale 两列为 null；不预插设置行", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: await migrationsUpto(9) });

    const [user] = await db.insert(appUser).values({ email: "persona-scale-mig@test.invalid" }).returning();
    const [saveRow] = (
      await db.execute<{ id: string }>(
        sql`insert into "save" ("user_id", "name", "rules_version") values (${user!.id}::uuid, '旧档', 'test') returning "id"`,
      )
    ).rows;
    await db.execute(sql`insert into npc_card (save_id, name, persona, conduct)
      values (null, '顾惜珠', '旧全局人设', '旧行事')`);
    await db.execute(sql`insert into npc_card (save_id, name, persona)
      values (${saveRow!.id}::uuid, '顾惜珠', '旧档人设')`);

    await migrate(db, { migrationsFolder: "drizzle" });

    const cards = await db.select().from(npcCard).orderBy(npcCard.id);
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.scale).toBeNull();
      expect(card.scaleNote).toBeNull();
    }
    expect(cards.find((card) => card.saveId === null)!.conduct).toBe("旧行事");

    const settings = await db.select().from(schema.userChatSetting);
    expect(settings).toHaveLength(0);
  }, 60_000);
});
