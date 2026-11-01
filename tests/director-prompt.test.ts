import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  DIRECTOR_HISTORY_LIMIT,
  DIRECTOR_NOTE_MAX,
  DIRECTOR_SYS,
  buildDirectorPrompt,
  directorNoteBlock,
} from "@/prompts/director";
import { buildMeetingSpeechPrompt, buildMeetingSummaryPrompt } from "@/prompts/meeting";
import { buildNpcChatPrompt, npcChatSystem, npcChatUser, type NpcChatContext } from "@/prompts/npc-chat";

/** D⑦：导演提示生成提示词、注入段落与不可进入的输入。 */

const directorCtx = {
  persona: { name: "顾惜珠", persona: "谨慎寡言，念旧。", conduct: "凡事先请旨。" },
  scale: "亲密",
  history: [
    { speaker: "皇上", body: "户部的账如何？" },
    { speaker: "顾惜珠", body: "臣已复核。（拱手）〔陛下似乎不信我〕" },
    { speaker: "皇上", body: "朕知道了。" },
  ],
};

const npcCtx: NpcChatContext = {
  persona: { name: "顾惜珠", persona: "谨慎寡言。", conduct: "凡事先请旨。", scale: "亲密" },
  posts: [],
  powers: [],
  history: [{ role: "player", body: "户部的账如何？", speaker: "皇上" }],
  date: "嘉靖元年三月中旬",
  turn: 3,
  length: "适中",
};

describe("导演提示生成提示词", () => {
  it("system 要求严格 JSON 且只输出一个对象", () => {
    const prompt = buildDirectorPrompt(directorCtx);
    expect(prompt.system).toBe(DIRECTOR_SYS);
    expect(prompt.system).toContain("只输出一个JSON对象");
    expect(prompt.system).toContain("不是事实");
    expect(prompt.system).toContain("不是皇上旨意");
  });

  it("user 带人设摘要、内容尺度、最近对话与导演任务", () => {
    const user = buildDirectorPrompt(directorCtx).user;
    expect(user).toContain("姓名：顾惜珠");
    expect(user).toContain("个性：谨慎寡言，念旧。");
    expect(user).toContain("行事风格：凡事先请旨。");
    expect(user).toContain("内容尺度：亲密");
    expect(user).toContain("皇上：户部的账如何？");
    expect(user).toContain("顾惜珠：臣已复核。（拱手）");
    expect(user).toContain("【导演任务】");
    expect(user).toContain("可为空");
  });

  it("心声〔〕不进导演输入；动作与台词保留", () => {
    const user = buildDirectorPrompt(directorCtx).user;
    expect(user).not.toContain("陛下似乎不信我");
    expect(user).toContain("（拱手）");
    expect(user).toContain("臣已复核。");
  });

  it(`最近对话只取最后 ${DIRECTOR_HISTORY_LIMIT} 条`, () => {
    const history = Array.from({ length: DIRECTOR_HISTORY_LIMIT + 4 }, (_, index) => ({
      speaker: "皇上",
      body: `第${index}条`,
    }));
    const user = buildDirectorPrompt({ ...directorCtx, history }).user;
    expect(user).not.toContain("第0条");
    expect(user).not.toContain("第3条");
    expect(user).toContain(`第${DIRECTOR_HISTORY_LIMIT + 3}条`);
    expect(user).toContain(`第${DIRECTOR_HISTORY_LIMIT}条`);
  });

  it("遵守内容尺度两条底线，并写死不可越过的护栏", () => {
    const user = buildDirectorPrompt(directorCtx).user;
    expect(user).toContain("所有角色一律按成年人对待，不涉及未成年人");
    expect(user).toContain("不影射现实政治人物");
    expect(user).toContain("不得宣称任何朝政事实");
    expect(user).toContain("拨款、任免、调兵、灾情、战事、进度");
    expect(user).toContain("不得引入上下文没有的数字、日期、钱粮、兵力");
    expect(user).toContain("不得替皇上做决定");
    expect(user).toContain("不得安排角色去「办成」某事");
    expect(user).toContain("不触发口谕与提案");
  });

  it("输出约定 note 最多约 120 字、可为空", () => {
    const user = buildDirectorPrompt(directorCtx).user;
    expect(user).toContain(`{"note":"一两句话，最多约 ${DIRECTOR_NOTE_MAX} 字，可为空"}`);
    expect(user).toContain("只有 note 一个键");
  });

  it("自定义尺度说明原样进入导演提示", () => {
    const user = buildDirectorPrompt({
      ...directorCtx,
      scale: "自定义",
      scaleNote: "只在私下相处时亲昵。",
    }).user;
    expect(user).toContain("内容尺度：自定义");
    expect(user).toContain("只在私下相处时亲昵。");
  });
});

describe("注入 npc_chat：位置与标注", () => {
  const note = "下一句可以问问户部的账，语气缓一些。";

  it("段落标明「旁白参考，非事实非旨意，冲突以规则为准」", () => {
    const block = directorNoteBlock(note);
    expect(block).toContain("旁白参考");
    expect(block).toContain("非事实");
    expect(block).toContain("非旨意");
    expect(block).toContain("冲突以规则为准");
    expect(block).toContain(note);
    expect(directorNoteBlock("   ")).toBe("");
  });

  it("注入位置在铁律/内容尺度/篇幅之后、输出格式之前", () => {
    const system = npcChatSystem({ ...npcCtx, directorNote: note });
    const noteAt = system.indexOf(note);
    expect(noteAt).toBeGreaterThan(system.indexOf("铁律："));
    expect(noteAt).toBeGreaterThan(system.indexOf("内容尺度："));
    expect(noteAt).toBeGreaterThan(system.indexOf("篇幅："));
    expect(noteAt).toBeLessThan(system.indexOf("输出格式："));
    expect(system).toContain("冲突以规则为准");
  });

  it("note 只进 system，不进 user/聊天历史", () => {
    const prompt = buildNpcChatPrompt({ ...npcCtx, directorNote: note });
    expect(prompt.system).toContain(note);
    expect(prompt.user).not.toContain(note);
    expect(npcChatUser({ ...npcCtx, directorNote: note })).not.toContain(note);
  });

  it("没有导演提示时不注入空段", () => {
    const system = npcChatSystem({ ...npcCtx, directorNote: "" });
    expect(system).not.toContain("导演提示");
  });
});

describe("不进会议与其它意图输入", () => {
  it("会议发言/纪要提示词里不含导演提示段落", () => {
    const speech = buildMeetingSpeechPrompt({
      persona: { name: "顾惜珠", persona: "谨慎", voice: "克制", selfRef: "臣" },
      posts: [],
      powers: [],
      unconfigured: [],
      conflicts: [],
      topic: "廷议",
      participants: [{ name: "顾惜珠" }],
      history: [],
      roundNo: 1,
      directorNote: "不能被会议读到的旁白",
    } as never);
    expect(speech.system).not.toContain("导演提示");
    expect(speech.user).not.toContain("不能被会议读到的旁白");

    const summary = buildMeetingSummaryPrompt({
      topic: "廷议",
      participants: [{ name: "顾惜珠" }],
      speeches: [{ messageId: "m1", roundNo: 1, speaker: "顾惜珠", body: "臣以为。" }],
    });
    expect(summary.system).not.toContain("导演提示");
    expect(summary.user).not.toContain("导演提示");
  });

  it("story_interpret 输入里不含导演提示（导演块只由 npcChatSystem 注入）", () => {
    // 当前仓库还没有 story_interpret 的提示词实现；用源码契约守住：
    // 除 director.ts（定义）与 npc-chat.ts（唯一注入点）外，任何提示词模块
    // 都不得引用 directorNote / 导演提示，避免未来把它塞进意图识别输入。
    const promptDir = path.join(process.cwd(), "src", "prompts");
    const files = readdirSync(promptDir).filter((file) => file.endsWith(".ts"));
    const offenders = files.filter((file) => {
      if (file === "director.ts" || file === "npc-chat.ts") return false;
      const source = readFileSync(path.join(promptDir, file), "utf8");
      return source.includes("directorNote");
    });
    expect(offenders, `导演提示不得进入其它提示词输入：${offenders.join(", ")}`).toEqual([]);
  });
});
