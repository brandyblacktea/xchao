import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  oralGroupMemberSignature,
  oralGroupMembershipSignature,
  oralSourceIdentity,
  planOralSourceRootBackfill,
  planOralSourceRootBackfillIncremental,
  type OralWorkflowRow,
} from "@/lib/workflow/p2/source-root-backfill";

function row(over: Partial<OralWorkflowRow> & { id: string }): OralWorkflowRow {
  return {
    userId: "u1",
    saveId: "s1",
    sourceMode: "single_message",
    sourceMessageId: "m1",
    conversationId: null,
    summonNo: null,
    intentType: "oral_edict",
    status: "draft",
    oracleText: "旨",
    title: "t",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    executedVersion: null,
    ...over,
  };
}

describe("t07-p2 source-root backfill plan", () => {
  it("single_message 归组并 open", () => {
    const plans = planOralSourceRootBackfill([row({ id: "w1", status: "draft" })]);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.state).toBe("open");
    expect(plans[0]!.currentWorkflowId).toBe("w1");
    expect(plans[0]!.workflows[0]!.revisionNo).toBe(1);
  });

  it("voided 组 → voided 根 state", () => {
    const plans = planOralSourceRootBackfill([
      row({ id: "w1", status: "rejected", createdAt: new Date(1) }),
      row({ id: "v", status: "voided", createdAt: new Date(2) }),
    ]);
    expect(plans[0]!.state).toBe("voided");
    expect(plans[0]!.currentWorkflowId).toBeNull();
  });

  it("独立双 rejected → conflict_frozen", () => {
    const plans = planOralSourceRootBackfill([
      row({ id: "r1", status: "rejected", sourceMessageId: "m1", createdAt: new Date(1) }),
      row({
        id: "r2",
        status: "rejected",
        sourceMessageId: "m1",
        createdAt: new Date(2),
        parentWorkflowId: null,
      }),
    ]);
    expect(plans[0]!.state).toBe("conflict_frozen");
  });

  it("撤回重建：全组规划 revision_no 递增不重占 1", () => {
    const plans = planOralSourceRootBackfill([
      row({ id: "w1", status: "withdrawn", createdAt: new Date(1), sourceRootId: "root-1", revisionNo: 1 }),
      row({ id: "w2", status: "draft", createdAt: new Date(2) }),
    ]);
    expect(plans[0]!.workflows).toEqual([
      { workflowId: "w1", revisionNo: 1, rootWorkflowId: "w1" },
      { workflowId: "w2", revisionNo: 2, rootWorkflowId: "w1" },
    ]);
  });

  it("planOralSourceRootBackfillIncremental 仅处理含未关联成员的组", () => {
    const plans = planOralSourceRootBackfillIncremental([
      row({ id: "a", status: "draft", sourceRootId: "r1", revisionNo: 1 }),
      row({ id: "b", status: "draft", sourceMessageId: "m2" }),
    ]);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.workflows.some((w) => w.workflowId === "b")).toBe(true);
  });

  it("已关联 revision=7 protocol=2 增量规划保留序号", () => {
    const plans = planOralSourceRootBackfillIncremental([
      row({
        id: "p2",
        status: "approved",
        sourceRootId: "root-1",
        revisionNo: 7,
        protocolVersion: 2,
        createdAt: new Date(1),
      }),
      row({ id: "w2", status: "draft", createdAt: new Date(2) }),
    ]);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.workflows.find((w) => w.workflowId === "p2")!.revisionNo).toBe(7);
    expect(plans[0]!.workflows.find((w) => w.workflowId === "w2")!.revisionNo).toBe(8);
  });

  it("oralGroupMemberSignature 检测组成员变化", () => {
    const g1 = [row({ id: "a", status: "draft" })];
    const g2 = [row({ id: "a", status: "withdrawn" })];
    expect(oralGroupMemberSignature(g1)).not.toBe(oralGroupMemberSignature(g2));
  });

  it("oralGroupMembershipSignature 忽略回填自身写入的关联列", () => {
    const before = [row({ id: "a", status: "draft" })];
    const after = [
      row({ id: "a", status: "draft", sourceRootId: "root-1", revisionNo: 1, protocolVersion: 2 }),
    ];
    expect(oralGroupMembershipSignature(after)).toBe(oralGroupMembershipSignature(before));
    expect(oralGroupMembershipSignature([row({ id: "a", status: "withdrawn" })])).not.toBe(
      oralGroupMembershipSignature(before),
    );
  });

  it("oralSourceIdentity 召见键", () => {
    const id = oralSourceIdentity(
      row({
        id: "w",
        sourceMode: "summon",
        sourceMessageId: null,
        conversationId: "c1",
        summonNo: 2,
      }),
    );
    expect(id).toEqual({ sourceKind: "summon", sourceKey: "summon:c1:2" });
  });
});

describe("t07-p2 0015 down 回滚契约", () => {
  const downSql = readFileSync(
    path.resolve(import.meta.dirname, "..", "drizzle", "0015_down.sql"),
    "utf8",
  );

  it("down 不 drop 0015 保留的 legacy 唯一索引（R1 分阶段）", () => {
    expect(downSql).not.toMatch(/DROP\s+INDEX[^;]*gov_workflow_oral_decree_unique/i);
    expect(downSql).not.toMatch(/DROP\s+INDEX[^;]*gov_workflow_summon_unique/i);
  });

  it("down 以 IF NOT EXISTS 恢复 legacy 索引（防重复的闸门在索引本身，不在 down）", () => {
    const restore = downSql
      .split("\n")
      .filter((l) => l.includes("gov_workflow_oral_decree_unique"));
    expect(restore).toHaveLength(1);
    expect(restore[0]).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS/);
  });

  it("down 清理 0015 新建对象", () => {
    for (const idx of [
      "gov_workflow_p2_active_unique",
      "gov_workflow_parent_unique",
      "gov_workflow_source_root_revision_unique",
    ]) {
      expect(downSql).toMatch(new RegExp(`DROP INDEX IF EXISTS "${idx}"`));
    }
    expect(downSql).toMatch(/DROP TABLE IF EXISTS "workflow_source_root"/);
    expect(downSql).toMatch(/DROP COLUMN IF EXISTS "source_root_id"/);
  });
});
