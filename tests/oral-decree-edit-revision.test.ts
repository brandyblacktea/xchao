// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import type { WorkflowDraft } from "@/lib/workflow/client";

/** 编辑口谕必须绑定「开始编辑时」的 revision（PR65 返修）。 */

function draft(revision: number, status = "draft"): WorkflowDraft {
  return {
    id: "d1", title: `原题-r${revision}`, oracleText: `原文-r${revision}`,
    status, revision, sourceMessageId: "22222222-2222-4222-8222-222222222201",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

type OnUpdate = (draft: WorkflowDraft, title: string, oracleText: string) => Promise<boolean>;

function renderPanel(options: { drafts: WorkflowDraft[]; onUpdate?: ReturnType<typeof vi.fn<OnUpdate>> }) {
  const onUpdate = options.onUpdate ?? vi.fn<OnUpdate>(async () => true);
  const onReload = vi.fn();
  const view = render(createElement(OralDecreePanel, {
    drafts: options.drafts,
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

function startEdit(view: ReturnType<typeof renderPanel>): void {
  fireEvent.click(view.getByRole("button", { name: "修改" }));
}

afterEach(() => {
  cleanup();
});

describe("编辑 revision 绑定", () => {
  it("正常保存：用开始编辑时的 revision 与编辑后的内容提交", async () => {
    const current = draft(1);
    const view = renderPanel({ drafts: [current] });
    startEdit(view);
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "我的新标题" } });
    fireEvent.change(view.getByTestId("oral-edit-text"), { target: { value: "我的新原文" } });
    fireEvent.click(view.getByTestId("oral-edit-save"));

    await waitFor(() => expect(view.onUpdate).toHaveBeenCalledTimes(1));
    expect(view.onUpdate).toHaveBeenCalledWith(current, "我的新标题", "我的新原文");
    expect((view.onUpdate.mock.calls[0]![0] as WorkflowDraft).revision).toBe(1);
  });

  it("列表刷新到 r2 后：旧内容不会用 r2 提交，提示冲突并保留输入", async () => {
    const view = renderPanel({ drafts: [draft(1)] });
    startEdit(view);
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "旧窗口的修改" } });
    fireEvent.change(view.getByTestId("oral-edit-text"), { target: { value: "旧窗口的原文" } });

    view.rerender(createElement(OralDecreePanel, {
      drafts: [draft(2)], loading: false, busy: null, failure: null, loadError: null,
      onReload: view.onReload, onClose: () => {}, onUpdate: view.onUpdate,
      onWithdraw: async () => true, onReject: async () => true,
    }));
    await waitFor(() => expect(view.getByTestId("oral-edit-conflict")).toBeTruthy());

    fireEvent.click(view.getByTestId("oral-edit-save"));
    expect(view.onUpdate).not.toHaveBeenCalled();
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("旧窗口的修改");
    expect((view.getByTestId("oral-edit-text") as HTMLTextAreaElement).value).toBe("旧窗口的原文");
  });

  it("冲突后显式「以最新版本继续编辑」再提交：expectedRevision 变为最新版本，内容保留", async () => {
    const view = renderPanel({ drafts: [draft(1)] });
    startEdit(view);
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "合并后的标题" } });
    fireEvent.change(view.getByTestId("oral-edit-text"), { target: { value: "合并后的原文" } });

    view.rerender(createElement(OralDecreePanel, {
      drafts: [draft(2)], loading: false, busy: null, failure: null, loadError: null,
      onReload: view.onReload, onClose: () => {}, onUpdate: view.onUpdate,
      onWithdraw: async () => true, onReject: async () => true,
    }));
    await waitFor(() => expect((view.getByTestId("oral-edit-rebase") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(view.getByTestId("oral-edit-rebase"));
    fireEvent.click(view.getByTestId("oral-edit-save"));

    await waitFor(() => expect(view.onUpdate).toHaveBeenCalledTimes(1));
    const [submitted, title, text] = view.onUpdate.mock.calls[0]!;
    expect((submitted as WorkflowDraft).revision).toBe(2);
    expect(title).toBe("合并后的标题");
    expect(text).toBe("合并后的原文");
  });

  it("取消后重新编辑：重新绑定当前 revision，不复用旧编辑版本", async () => {
    const view = renderPanel({ drafts: [draft(3)] });
    startEdit(view);
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "第一次" } });
    fireEvent.click(view.getByTestId("oral-edit-cancel"));
    // 有未保存内容：先确认，取消则继续保留
    expect(view.getByTestId("oral-discard-confirm")).toBeTruthy();
    fireEvent.click(view.getByTestId("oral-discard-continue"));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("第一次");
    fireEvent.click(view.getByTestId("oral-edit-cancel"));
    fireEvent.click(view.getByTestId("oral-discard-confirm-button"));
    expect(view.queryByTestId("oral-edit-title")).toBeNull();

    // 列表在这期间刷新到 r4；重新打开编辑应绑定 r4。
    view.rerender(createElement(OralDecreePanel, {
      drafts: [draft(4)], loading: false, busy: null, failure: null, loadError: null,
      onReload: view.onReload, onClose: () => {}, onUpdate: view.onUpdate,
      onWithdraw: async () => true, onReject: async () => true,
    }));
    startEdit(view);
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "重新编辑" } });
    fireEvent.click(view.getByTestId("oral-edit-save"));
    await waitFor(() => expect(view.onUpdate).toHaveBeenCalledTimes(1));
    expect((view.onUpdate.mock.calls[0]![0] as WorkflowDraft).revision).toBe(4);
  });
});
