// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import type { WorkflowDraft } from "@/lib/workflow/client";

/** PR65 返修：外层卸载/切会话/保存中/多个消失草稿的未保存输入保护。 */

function draft(id: string, revision = 1): WorkflowDraft {
  return {
    id, title: `标题-${id}`, oracleText: `原文-${id}`, status: "draft", revision,
    sourceMessageId: "22222222-2222-4222-8222-222222222201",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

type OnUpdate = (draft: WorkflowDraft, title: string, oracleText: string) => Promise<boolean>;

interface Options {
  saveId?: string;
  conversationId?: string;
  open?: boolean;
  busy?: string | null;
  onUpdate?: ReturnType<typeof vi.fn<OnUpdate>>;
}

function panelProps(drafts: WorkflowDraft[], options: Options = {}) {
  return {
    drafts,
    open: options.open ?? true,
    saveId: options.saveId ?? "save-1",
    conversationId: options.conversationId ?? "conv-a",
    loading: false,
    busy: options.busy ?? null,
    failure: null,
    loadError: null,
    onReload: () => {},
    onClose: () => {},
    onUpdate: options.onUpdate ?? vi.fn<OnUpdate>(async () => true),
    onWithdraw: async () => true,
    onReject: async () => true,
  };
}

function renderPanel(drafts: WorkflowDraft[], options: Options = {}) {
  const onUpdate = options.onUpdate ?? vi.fn<OnUpdate>(async () => true);
  const view = render(createElement(OralDecreePanel, panelProps(drafts, { ...options, onUpdate })));
  return { ...view, onUpdate, rerenderPanel: (next: WorkflowDraft[], nextOptions: Options = {}) => {
    view.rerender(createElement(OralDecreePanel, panelProps(next, { ...options, ...nextOptions, onUpdate })));
  } };
}

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  clearOralEditBufferMemory();
});

describe("外层关闭/卸载与切会话后恢复", () => {
  it("外层关闭对话（组件卸载）后重新打开，同一会话的未保存输入可恢复", () => {
    const first = renderPanel([draft("A")]);
    fireEvent.click(within(first.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(first.getByTestId("oral-edit-title"), { target: { value: "卸载前输入" } });
    first.unmount();

    // 重新打开对话（新组件实例）
    const second = renderPanel([draft("A")]);
    return waitFor(() => expect(second.getByTestId("oral-draft-dirty-A")).toBeTruthy()).then(() => {
      fireEvent.click(within(second.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
      expect((second.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("卸载前输入");
    });
  });

  it("切换会话后再切回：A 会话的未保存输入仍在，且不会串到 B", () => {
    const view = renderPanel([draft("A")]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "A 会话输入" } });

    view.rerenderPanel([draft("A")], { conversationId: "conv-b" });
    expect(view.queryByTestId("oral-edit-title")).toBeNull();
    expect(view.queryByTestId("oral-draft-dirty-A")).toBeNull();

    view.rerenderPanel([draft("A")], { conversationId: "conv-a" });
    return waitFor(() => expect(view.getByTestId("oral-draft-dirty-A")).toBeTruthy()).then(() => {
      fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
      expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("A 会话输入");
    });
  });
});

describe("保存请求在途时不能继续编辑", () => {
  it("busy 期间标题/原文输入禁用，避免成功回调删除缓冲时吞掉后输入内容", () => {
    const view = renderPanel([draft("A")]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "保存前内容" } });

    view.rerenderPanel([draft("A")], { busy: "update:A" });
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).disabled).toBe(true);
    expect((view.getByTestId("oral-edit-text") as HTMLTextAreaElement).disabled).toBe(true);
    // 保存按钮也保持禁用，避免重复提交
    expect((view.getByTestId("oral-edit-save") as HTMLButtonElement).disabled).toBe(true);

    view.rerenderPanel([draft("A")], { busy: null });
    fireEvent.click(view.getByTestId("oral-edit-save"));
    expect(view.onUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: "A", revision: 1 }), "保存前内容", "原文-A");
  });
});

describe("多个不在列表中的未保存缓冲都可访问", () => {
  it("A、B 都从列表消失时都显示独立入口；可恢复编辑、显式放弃，草稿回来后回到列表", () => {
    const view = renderPanel([draft("A"), draft("B")]);
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "A 消失输入" } });
    fireEvent.click(within(view.getByTestId("oral-draft-B")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "B 消失输入" } });

    view.rerenderPanel([]);
    expect(view.getByTestId("oral-orphan-A")).toBeTruthy();
    expect(view.getByTestId("oral-orphan-B")).toBeTruthy();
    // 当前 editingId 是 B：B 的编辑卡可直接访问
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("B 消失输入");

    // 切到 A 恢复编辑，再切回 B：两条消失缓冲都可访问
    fireEvent.click(view.getByTestId("oral-orphan-resume-A"));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("A 消失输入");
    fireEvent.click(view.getByTestId("oral-orphan-resume-B"));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("B 消失输入");

    // 显式放弃 B
    fireEvent.click(view.getByTestId("oral-edit-cancel"));
    fireEvent.click(view.getByTestId("oral-discard-confirm-button"));
    expect(view.queryByTestId("oral-orphan-B")).toBeNull();
    expect(view.getByTestId("oral-orphan-A")).toBeTruthy();

    // A 再出现：回到列表并显示未保存修改
    view.rerenderPanel([draft("A")]);
    expect(view.queryByTestId("oral-orphan-A")).toBeNull();
    expect(view.getByTestId("oral-draft-dirty-A")).toBeTruthy();
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("A 消失输入");
  });
});
