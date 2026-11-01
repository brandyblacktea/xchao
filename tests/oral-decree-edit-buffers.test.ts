// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import type { WorkflowDraft } from "@/lib/workflow/client";

/** 多条草稿的未保存输入缓冲（PR65 返修）。 */

function draft(id: string, revision: number, status = "draft"): WorkflowDraft {
  return {
    id, title: `标题-${id}`, oracleText: `原文-${id}`, status, revision,
    sourceMessageId: "22222222-2222-4222-8222-222222222201",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

type OnUpdate = (draft: WorkflowDraft, title: string, oracleText: string) => Promise<boolean>;

function renderPanel(drafts: WorkflowDraft[], extras: { open?: boolean; conversationId?: string } = {}) {
  const onUpdate = vi.fn<OnUpdate>(async () => true);
  const onReload = vi.fn();
  const view = render(createElement(OralDecreePanel, {
    open: extras.open ?? true,
    conversationId: extras.conversationId ?? "conv-a",
    drafts,
    loading: false,
    busy: null,
    failure: null,
    loadError: null,
    onReload,
    onClose: () => {},
    onUpdate,
    onWithdraw: async () => true,
    onReject: async () => true,
  }));
  return { ...view, onUpdate, onReload };
}

function rerenderPanel(view: ReturnType<typeof renderPanel>, drafts: WorkflowDraft[], extras: { open?: boolean; conversationId?: string } = {}) {
  view.rerender(createElement(OralDecreePanel, {
    open: extras.open ?? true,
    conversationId: extras.conversationId ?? "conv-a",
    drafts,
    loading: false,
    busy: null,
    failure: null,
    loadError: null,
    onReload: view.onReload,
    onClose: () => {},
    onUpdate: view.onUpdate,
    onWithdraw: async () => true,
    onReject: async () => true,
  }));
}

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  clearOralEditBufferMemory();
});

describe("多条草稿切换不丢未保存输入", () => {
  it("编辑 A 后点 B 的「修改」再切回 A：A 的输入仍在，保存用 A 的开始 revision", async () => {
    const view = renderPanel([draft("A", 1), draft("B", 4)]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "A 的未保存标题" } });
    fireEvent.change(view.getByTestId("oral-edit-text"), { target: { value: "A 的未保存原文" } });

    // 切到 B；A 的输入不能丢
    fireEvent.click(within(view.getByTestId("oral-draft-B")).getByRole("button", { name: "修改" }));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("标题-B");
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "B 的未保存标题" } });
    expect(view.getByTestId("oral-draft-dirty-A")).toBeTruthy();

    // 切回 A：恢复 A 的输入
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("A 的未保存标题");
    expect((view.getByTestId("oral-edit-text") as HTMLTextAreaElement).value).toBe("A 的未保存原文");

    fireEvent.click(view.getByTestId("oral-edit-save"));
    await waitFor(() => expect(view.onUpdate).toHaveBeenCalledTimes(1));
    expect((view.onUpdate.mock.calls[0]![0] as WorkflowDraft).id).toBe("A");
    expect((view.onUpdate.mock.calls[0]![0] as WorkflowDraft).revision).toBe(1);
    expect(view.onUpdate.mock.calls[0]![1]).toBe("A 的未保存标题");
    expect(view.onUpdate.mock.calls[0]![2]).toBe("A 的未保存原文");

    // B 的未保存输入也仍在
    fireEvent.click(within(view.getByTestId("oral-draft-B")).getByRole("button", { name: "修改" }));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("B 的未保存标题");
  });

  it("冲突后切到 B 再回 A：冲突提示与 A 输入都保留，rebase 后用新 revision 提交", async () => {
    const view = renderPanel([draft("A", 1), draft("B", 4)]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "A 冲突输入" } });

    rerenderPanel(view, [draft("A", 2, "awaiting_review"), draft("B", 4)]);
    await waitFor(() => expect(view.getByTestId("oral-edit-conflict")).toBeTruthy());

    fireEvent.click(within(view.getByTestId("oral-draft-B")).getByRole("button", { name: "修改" }));
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    expect(view.getByTestId("oral-edit-conflict")).toBeTruthy();
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("A 冲突输入");

    fireEvent.click(view.getByTestId("oral-edit-rebase"));
    fireEvent.click(view.getByTestId("oral-edit-save"));
    await waitFor(() => expect(view.onUpdate).toHaveBeenCalledTimes(1));
    expect((view.onUpdate.mock.calls[0]![0] as WorkflowDraft).revision).toBe(2);
    expect(view.onUpdate.mock.calls[0]![1]).toBe("A 冲突输入");
  });

  it("取消修改要确认：继续编辑保留输入，确认放弃后恢复原值", () => {
    const view = renderPanel([draft("A", 1)]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "不要丢" } });

    fireEvent.click(view.getByTestId("oral-edit-cancel"));
    expect(view.getByTestId("oral-discard-confirm")).toBeTruthy();
    fireEvent.click(view.getByTestId("oral-discard-continue"));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("不要丢");

    fireEvent.click(view.getByTestId("oral-edit-cancel"));
    fireEvent.click(view.getByTestId("oral-discard-confirm-button"));
    expect(view.queryByTestId("oral-edit-title")).toBeNull();
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("标题-A");
  });

  it("列表刷新后目标草稿消失：未保存输入保留在独立编辑卡，可刷新或显式放弃", () => {
    const view = renderPanel([draft("A", 1), draft("B", 4)]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "消失前的输入" } });

    rerenderPanel(view, [draft("B", 4)]);
    const orphan = view.getByTestId("oral-orphan-A");
    expect(orphan.textContent).toContain("草稿已不在列表中");
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("消失前的输入");

    fireEvent.click(view.getByTestId("oral-edit-reload"));
    expect(view.onReload).toHaveBeenCalled();

    fireEvent.click(view.getByTestId("oral-edit-cancel"));
    fireEvent.click(view.getByTestId("oral-discard-confirm-button"));
    expect(view.queryByTestId("oral-orphan-A")).toBeNull();
  });

  it("关闭面板再打开：未保存输入仍在（面板保持挂载）", () => {
    const view = renderPanel([draft("A", 1)]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "关闭后还在" } });

    rerenderPanel(view, [draft("A", 1)], { open: false });
    rerenderPanel(view, [draft("A", 1)], { open: true });
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("关闭后还在");
  });

  it("换会话时清空未保存缓冲，避免串到别的会话", () => {
    const view = renderPanel([draft("A", 1)]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "旧会话输入" } });
    rerenderPanel(view, [draft("A", 1)], { conversationId: "conv-b" });
    expect(view.queryByTestId("oral-edit-title")).toBeNull();
  });
});
