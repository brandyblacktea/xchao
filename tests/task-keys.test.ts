import { describe, expect, it } from "vitest";

import { TASK_KEYS } from "@/ai/runTask";

/**
 * 角色对话（`npc_chat`）与角色回奏（`npc_reply`）的配置能力。
 *
 * 需求对照 R04 的原话：「当前 `TASK_KEYS` 只有 `parse/report/open_parse`；
 * 自由聊天未接」→ 补「`npc_chat` 的选择、保存、加载和实际调用；与回奏区分」。
 *
 * P0 只做到**能选、能存、能读、`resolveRoute` 解析到它**；
 * 真实聊天调用已在 P2-1 接通（见 tests/chat.integration.test.ts）。
 */

describe("TASK_KEYS", () => {
  it("包含角色聊天 npc_chat", () => {
    expect(TASK_KEYS).toContain("npc_chat");
  });

  it("包含角色回奏 npc_reply（两者必须能分别配置）", () => {
    expect(TASK_KEYS).toContain("npc_reply");
  });

  it("聊天与回奏是两个不同的键，不能合并", () => {
    expect(TASK_KEYS).toContain("npc_chat");
    expect(TASK_KEYS).toContain("npc_reply");
    expect("npc_chat").not.toBe("npc_reply");
  });

  it("包含会议纪要 meeting_summary（P2-2 已接调用方）", () => {
    expect(TASK_KEYS).toContain("meeting_summary");
  });

  it("包含剧情意图抽取与口谕草稿起草 story_interpret（T07 切片一已接调用方）", () => {
    expect(TASK_KEYS).toContain("story_interpret");
  });

  it("原有的三个任务键没被改动", () => {
    for (const k of ["parse", "report", "open_parse"]) {
      expect(TASK_KEYS).toContain(k);
    }
  });

  it("不把还没有调用方的 taskKey 提前加进来（留表≠可用）", () => {
    // SPEC §5.7 表里这些都有，但本期没有调用方。
    // 加进来会让设置页出现「可选但选了没用」的项。
    for (const k of ["edict_draft", "portrait_state", "npc_zou", "piao", "pihong"]) {
      expect(TASK_KEYS).not.toContain(k);
    }
    // meeting_summary 与 story_interpret 已有真实调用方，与上面这些不同。
    expect(TASK_KEYS).toContain("meeting_summary");
    expect(TASK_KEYS).toContain("story_interpret");
  });
});
