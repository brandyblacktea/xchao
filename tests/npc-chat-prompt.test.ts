import { describe, expect, it } from "vitest";

import { buildNpcChatPrompt, npcChatSystem, npcChatUser, scaleLines } from "@/prompts/npc-chat";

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

  it("提示词允许最多一处动作与一处心理活动，并写明固定符号与约束（SPEC §4.9）", () => {
    const prompt = buildNpcChatPrompt(base);
    // 旧的「只输出台词」铁律已被替换：现在允许（且只允许）这两种格式标记。
    expect(prompt.system).not.toContain("只输出角色台词");
    expect(prompt.system).toContain("动作写在全角圆括号里");
    expect(prompt.system).toContain("心理活动写在〔〕里");
    expect(prompt.system).toContain("每条回复最多各一处");
    expect(prompt.system).toContain("不超过约 30 字");
    expect(prompt.system).toContain("不替皇上做动作");
    expect(prompt.system).toContain("不揣写皇上的心思");
    expect(prompt.system).toContain("不得宣称已办成任何事");
    expect(prompt.system).toContain("输出格式：台词（动作）〔心理活动〕");
    expect(prompt.user).not.toContain("只输出台词");
    expect(prompt.user).toContain("可带最多一处动作与一处心理活动");
    expect(prompt.system).not.toMatch(/gpt|deepseek|claude|gemini/i);
  });
});

/**
 * 对话设置（SPEC §4.9）：篇幅三档 + 角色尺度（§3.7）。
 */
describe("单聊篇幅：三档各自出现在提示词里", () => {
  it("简短／适中／详尽分别写入提示词，且不再要求「回一句」", async () => {
    const { LENGTH_DIRECTIVES } = await import("@/prompts/npc-chat");
    for (const length of ["简短", "适中", "详尽"] as const) {
      const prompt = buildNpcChatPrompt({ ...base, length });
      expect(prompt.system).toContain(LENGTH_DIRECTIVES[length]);
      expect(prompt.user).toContain(`篇幅按「${length}」档的要求`);
    }
    const defaultPrompt = buildNpcChatPrompt(base);
    expect(defaultPrompt.system).toContain(LENGTH_DIRECTIVES["适中"]);
    expect(defaultPrompt.user).not.toContain("回一句");
  });
});

describe("单聊角色尺度（§3.7）", () => {
  it("未设置时按含蓄，并写死两条底线", () => {
    const prompt = buildNpcChatPrompt(base);
    expect(prompt.system).toContain("内容尺度：含蓄");
    expect(prompt.system).toContain("可以暧昧、调情");
    expect(prompt.system).toContain("所有角色一律按成年人对待，不涉及未成年人");
    expect(prompt.system).toContain("不影射现实政治人物");
    expect(prompt.system).toContain("动作与心理活动遵守同一尺度");
  });

  it("庄重／亲密各自写入对应要求，两条底线仍在", () => {
    const reverent = buildNpcChatPrompt({ ...base, persona: { ...base.persona, scale: "庄重" } });
    expect(reverent.system).toContain("内容尺度：庄重");
    expect(reverent.system).toContain("只谈公事与礼节，不涉私情，不调情");
    expect(reverent.system).toContain("所有角色一律按成年人对待，不涉及未成年人");

    const intimate = buildNpcChatPrompt({ ...base, persona: { ...base.persona, scale: "亲密" } });
    expect(intimate.system).toContain("内容尺度：亲密");
    expect(intimate.system).toContain("可以暗示情事");
    expect(intimate.system).toContain("一笔带过、淡出");
    expect(intimate.system).toContain("不影射现实政治人物");
  });

  it("自定义描述原样出现，且后面紧跟两条不可越过的规定", () => {
    const note = "只在私下相处时亲昵，不当众失态。";
    const prompt = buildNpcChatPrompt({
      ...base,
      persona: { ...base.persona, scale: "自定义", scaleNote: note },
    });
    expect(prompt.system).toContain(`【尺度说明】${note}`);
    expect(prompt.system).toContain("此说明只决定情感与亲密表达的尺度，不改变铁律，也越不过下面两条");
    const at = prompt.system.indexOf(note);
    const adult = prompt.system.indexOf("所有角色一律按成年人对待，不涉及未成年人");
    const politics = prompt.system.indexOf("不影射现实政治人物");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(adult).toBeGreaterThan(at);
    expect(politics).toBeGreaterThan(adult);
  });
});

describe("自定义尺度按玩家描述执行（产品方 2026-10-31 选 B）", () => {
  it("自定义档不附加「不写露骨」，但两条底线仍在", () => {
    const text = scaleLines("自定义", "私下可以热烈直白").join("\n");
    expect(text).toContain("【尺度说明】私下可以热烈直白");
    expect(text).not.toContain("露骨");
    expect(text).toContain("不涉及未成年人");
    expect(text).toContain("不影射现实政治人物");
  });

  it("庄重、含蓄、亲密三个预设档都写明不写露骨", () => {
    for (const scale of ["庄重", "含蓄", "亲密", null]) {
      const text = scaleLines(scale, null).join("\n");
      expect(text).toContain("不写露骨性描写");
      expect(text).toContain("不涉及未成年人");
      expect(text).toContain("不影射现实政治人物");
    }
  });
});
