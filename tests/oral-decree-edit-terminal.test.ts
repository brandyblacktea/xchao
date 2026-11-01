// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import type { WorkflowDraft } from "@/lib/workflow/client";

/** PR65 返修：缓冲落到终态（approved/rejected/withdrawn）后仍可只读查看/复制/放弃，绝不改回可写。 */

function draft(id: string, status: string, revision = 1): WorkflowDraft {
  return {
    id, title: `标题-${id}`, oracleText: `原文-${id}`, status, revision,
    sourceMessageId: "22222222-2222-4222-8222-222222222201",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function renderPanel(drafts: WorkflowDraft[], saveId = "save-terminal", conversationId = "conv-a") {
  const onUpdate = vi.fn(async () => true);
  const view = render(createElement(OralDecreePanel, {
    open: true, saveId, conversationId, drafts,
    loading: false, busy: null, failure: null, loadError: null,
    onReload: () => {}, onClose: () => {}, onUpdate,
    onWithdraw: async () => true, onReject: async () => true,
  }));
  return { ...view, onUpdate, rerenderPanel: (next: WorkflowDraft[]) => {
    view.rerender(createElement(OralDecreePanel, {
      open: true, saveId, conversationId, drafts: next,
      loading: false, busy: null, failure: null, loadError: null,
      onReload: () => {}, onClose: () => {}, onUpdate,
      onWithdraw: async () => true, onReject: async () => true,
    }));
  } };
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearOralEditBufferMemory();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  clearOralEditBufferMemory();
});

describe("终态草稿的未保存缓冲", () => {
  it.each(["rejected", "withdrawn", "approved"])("状态变为 %s：显示只读入口，不出现保存/修改，可复制与放弃", async (status) => {
    const view = renderPanel([draft("A", "draft")]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "终态前输入" } });

    view.rerenderPanel([draft("A", status, 2)]);
    // 当前仍在编辑：直接显示只读 terminal 编辑器，不出现保存/修改
    await waitFor(() => expect(view.getByTestId("oral-edit-terminal")).toBeTruthy());
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).readOnly).toBe(true);
    expect((view.getByTestId("oral-edit-text") as HTMLTextAreaElement).readOnly).toBe(true);
    expect(view.queryByTestId("oral-edit-save")).toBeNull();
    expect(view.queryByTestId("oral-edit-rebase")).toBeNull();
    expect(view.onUpdate).not.toHaveBeenCalled();

    // 完成查看后，卡片上仍保留只读入口，没有「修改」
    fireEvent.click(view.getByTestId("oral-edit-view-close"));
    await waitFor(() => expect(view.getByTestId("oral-terminal-buffer-A")).toBeTruthy());
    expect(view.queryByRole("button", { name: "修改" })).toBeNull();
  });

  it("复制未保存内容调用剪贴板；放弃走确认并移除缓冲", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const view = renderPanel([draft("A", "draft")]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "复制标题" } });
    fireEvent.change(view.getByTestId("oral-edit-text"), { target: { value: "复制原文" } });
    view.rerenderPanel([draft("A", "rejected", 2)]);
    await waitFor(() => expect(view.getByTestId("oral-edit-terminal")).toBeTruthy());

    fireEvent.click(view.getByTestId("oral-edit-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("复制标题\n复制原文"));
    fireEvent.click(view.getByTestId("oral-edit-terminal-discard"));
    fireEvent.click(view.getByTestId("oral-discard-confirm-button"));
    expect(view.queryByTestId("oral-edit-terminal")).toBeNull();
    // 缓冲被显式放弃后，卡片上的只读入口也消失
    await waitFor(() => expect(view.queryByTestId("oral-terminal-buffer-A")).toBeNull());
  });

  it("终态缓冲跨关闭/重开恢复后仍只能只读查看，不能静默丢弃或改回可写", async () => {
    const first = renderPanel([draft("A", "draft")]);
    fireEvent.click(within(first.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(first.getByTestId("oral-edit-title"), { target: { value: "跨会话终态输入" } });
    first.unmount();

    const second = renderPanel([draft("A", "withdrawn", 2)]);
    await waitFor(() => expect(second.getByTestId("oral-terminal-buffer-A")).toBeTruthy());
    expect(second.getByTestId("oral-terminal-buffer-A").textContent).toContain("已撤回");
    fireEvent.click(second.getByTestId("oral-terminal-view-A"));
    expect((second.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("跨会话终态输入");
    expect(second.queryByTestId("oral-edit-save")).toBeNull();
  });
});
