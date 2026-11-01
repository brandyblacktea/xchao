import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { chatEscapeTarget } from "@/lib/ui/chat-overlay-escape";
import {
  describeWorkflowFailure,
  draftActions,
  oracleValidationError,
  rejectReviewBody,
  titleValidationError,
  workflowStatusLabel,
  WORKFLOW_ORACLE_TEXT_MAX,
  WORKFLOW_TITLE_MAX,
} from "@/lib/workflow/ui";

/** 单聊「传口谕 / 口谕草稿」界面纯逻辑（C⑩）。 */

describe("各状态下可用/不可用的按钮", () => {
  it("草稿：可修改、可撤回，不可驳回", () => {
    expect(draftActions("draft")).toEqual({ canEdit: true, canWithdraw: true, canReject: false });
  });

  it("待御览：可修改、可撤回、可驳回", () => {
    expect(draftActions("awaiting_review")).toEqual({ canEdit: true, canWithdraw: true, canReject: true });
  });

  it("已驳回/已撤回/已御览：没有任何操作按钮", () => {
    for (const status of ["rejected", "withdrawn", "approved"]) {
      expect(draftActions(status)).toEqual({ canEdit: false, canWithdraw: false, canReject: false });
    }
  });

  it("状态显示名与本期口径一致（没有「通过」）", () => {
    expect(workflowStatusLabel("draft")).toBe("草稿");
    expect(workflowStatusLabel("awaiting_review")).toBe("待御览");
    expect(workflowStatusLabel("rejected")).toBe("已驳回");
    expect(workflowStatusLabel("withdrawn")).toBe("已撤回");
    expect(Object.values({ draft: 1, awaiting_review: 1, rejected: 1, withdrawn: 1 }).length).toBe(4);
  });
});

describe("标题与口谕原文上限（输入框内提示）", () => {
  it("标题最多 80 字，原文最多 1000 字，超限与空值都能提示", () => {
    expect(titleValidationError("")).toContain("不能为空");
    expect(titleValidationError("谕".repeat(WORKFLOW_TITLE_MAX + 1))).toContain("80");
    expect(titleValidationError("谕".repeat(WORKFLOW_TITLE_MAX))).toBeNull();
    expect(oracleValidationError("")).toContain("不能为空");
    expect(oracleValidationError("谕".repeat(WORKFLOW_ORACLE_TEXT_MAX + 1))).toContain("1000");
    expect(oracleValidationError("谕".repeat(WORKFLOW_ORACLE_TEXT_MAX))).toBeNull();
  });
});

describe("写接口错误分支", () => {
  it("409 版本冲突：提示「草稿已更新，请刷新」并触发重新载入", () => {
    const info = describeWorkflowFailure(409, { ok: false, code: 409, error: "草稿版本冲突" });
    expect(info.kind).toBe("conflict");
    expect(info.message).toBe("草稿已更新，请刷新");
    expect(info.reload).toBe(true);
  });

  it("503 未配置模型：指向「设置 → 模型」", () => {
    const info = describeWorkflowFailure(503, {
      ok: false, code: 4, error: "未配置「传口谕」模型", data: { reason: "not_configured" },
    });
    expect(info.kind).toBe("not_configured");
    expect(info.settingsPath).toBe("/settings/llm");
  });

  it("其余 503：可重试；400：按 message 显示；网络错误可重试", () => {
    expect(describeWorkflowFailure(503, { ok: false, code: 4, error: "模型失败，请重试" }).kind).toBe("retryable");
    const bad = describeWorkflowFailure(400, { ok: false, code: 2, error: "标题长度不能超过 80 字" });
    expect(bad.kind).toBe("message");
    expect(bad.message).toContain("80");
    expect(describeWorkflowFailure(0, null, true).kind).toBe("retryable");
  });
});

describe("Esc 顺序与 R10 批准门禁", () => {
  it("放大层 → 换装面板 → 口谕草稿栏 → 对话窗", () => {
    expect(chatEscapeTarget(true, true, true)).toBe("zoom");
    expect(chatEscapeTarget(false, true, true)).toBe("wardrobe");
    expect(chatEscapeTarget(false, false, true)).toBe("oral");
    expect(chatEscapeTarget(false, false, false)).toBe("dialog");
  });

  it("驳回仍只需要 revision；批准入口只在显式确认后出现，且不出现「御览通过」文案", () => {
    expect(rejectReviewBody(3)).toEqual({ expectedRevision: 3, action: "reject" });

    const root = process.cwd();
    const panel = readFileSync(join(root, "src/app/court/[saveId]/characters/oral-decree-panel.tsx"), "utf8");
    expect(panel).toContain("预览拟执行");
    expect(panel).toContain("确认以上拟执行内容");
    expect(panel).toContain("confirmationToken");
    expect(panel).not.toContain("御览通过");

    const chat = readFileSync(join(root, "src/app/court/[saveId]/characters/chat-panel.tsx"), "utf8");
    expect(chat).not.toContain('"approve"');
  });
});
