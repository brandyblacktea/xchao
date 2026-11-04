import { describe, expect, it } from "vitest";

import { mapRawOralWorkflowRow, parseOralWorkflowCreatedAt } from "@/lib/workflow/p2/oral-row-map";

describe("oral-row-map", () => {
  it("解析 ISO 字符串 created_at", () => {
    const d = parseOralWorkflowCreatedAt("2026-01-01T00:00:00.000Z");
    expect(d.getTime()).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
  });

  it("无效时间 fail-closed", () => {
    expect(() => parseOralWorkflowCreatedAt("not-a-date")).toThrow(/无效/);
  });

  it("mapRawOralWorkflowRow 与 postgres 字符串行", () => {
    const row = mapRawOralWorkflowRow({
      id: "w1",
      user_id: "u1",
      save_id: "s1",
      source_mode: "single_message",
      source_message_id: "m1",
      conversation_id: null,
      summon_no: null,
      intent_type: "oral_edict",
      status: "draft",
      oracle_text: "x",
      title: "t",
      created_at: "2026-01-02T12:00:00+08:00",
      executed_version: null,
      parent_workflow_id: null,
      parent_inherit_trust: null,
    });
    expect(row.createdAt).toBeInstanceOf(Date);
  });
});
