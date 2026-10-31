import { describe, expect, it } from "vitest";

import { buildNpcChatPrompt, npcChatSystem, npcChatUser } from "@/prompts/npc-chat";

/**
 * `npc_chat` 提示词组装（P2-1）。
 *
 * 模板只允许使用现有组织读取/权限派生给出的结果；缺资料时明确说「未提供」，
 * 不能凭空补人设、职权或数值。
 */

const base = {
  persona: {
    name: "顾惜珠",
    persona: "户部主事，谨慎寡言。",
    voice: "简洁、克制",
    selfRef: "臣",
    examples: ["臣以为，此数尚需复核。"],
  },
  posts: [{ post: "户部", org: "朝廷", fen: "钱粮", duty: "掌天下钱谷" }],
  powers: [{
    actions: ["拨款", "查账"],
    source: "position" as const,
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 50,
    limitUnit: "万两",
    basis: "户部常设",
  }],
  unconfigured: ["岗位「兵部」未配置常设权力"],
  conflicts: ["授权 g_1 额度单位不兼容"],
  history: [
    { role: "player" as const, body: "户部的账如何？", speaker: "皇上" },
    { role: "character" as const, body: "臣已复核。", speaker: "顾惜珠" },
  ],
  date: "嘉靖元年三月中旬",
  turn: 7,
};

describe("角色单聊提示词", () => {
  it("system 带人设、口吻、自称与游戏时间", () => {
    const system = npcChatSystem(base);
    expect(system).toContain("顾惜珠");
    expect(system).toContain("户部主事，谨慎寡言");
    expect(system).toContain("简洁、克制");
    expect(system).toContain("皇上");
    expect(system).toContain("嘉靖元年三月中旬");
    expect(system).toContain("第 7 回合");
  });

  it("user 带当前任职、有效职权、待核验项与最近对话", () => {
    const user = npcChatUser(base);
    expect(user).toContain("朝廷 · 户部");
    expect(user).toContain("掌天下钱谷");
    expect(user).toContain("拨款／查账");
    expect(user).toContain("账本 太仓");
    expect(user).toContain("上限 50万两");
    expect(user).toContain("岗位「兵部」未配置常设权力");
    expect(user).toContain("授权 g_1 额度单位不兼容");
    expect(user.indexOf("皇上：户部的账如何？")).toBeLessThan(
      user.indexOf("顾惜珠：臣已复核。"),
    );
  });

  it("「行事」在「口吻」之后输出；行事为空时不输出这一行", () => {
    const withConduct = npcChatSystem({
      ...base,
      persona: { ...base.persona, conduct: "谨慎持重，凡事先请旨" },
    });
    expect(withConduct).toContain("行事：谨慎持重，凡事先请旨");
    expect(withConduct.indexOf("口吻：")).toBeLessThan(withConduct.indexOf("行事："));
    expect(npcChatSystem(base)).not.toContain("行事：");
  });

  it("缺人设时不编造，明确说未提供", () => {
    const prompt = buildNpcChatPrompt({
      ...base,
      persona: { name: "无名氏" },
      posts: [],
      powers: [],
      history: [],
    });
    expect(prompt.system).toContain("角色卡未提供");
    expect(prompt.user).toContain("当前没有在任岗位");
    expect(prompt.user).toContain("没有给出已确认可用的授权");
    expect(prompt.user).toContain("（尚无对话）");
  });

  it("提示词只输出角色台词，不写死模型 ID", () => {
    const prompt = buildNpcChatPrompt(base);
    expect(prompt.system).toContain("只输出角色台词");
    expect(prompt.user).toContain("只输出台词");
    expect(prompt.system).not.toMatch(/gpt|deepseek|claude|gemini/i);
  });
});
