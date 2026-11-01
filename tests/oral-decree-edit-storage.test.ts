// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import type { WorkflowDraft } from "@/lib/workflow/client";

/** PR65 返修：sessionStorage 不可用/写入抛错时的提示与内存兜底。 */

function draft(id: string): WorkflowDraft {
  return {
    id, title: `标题-${id}`, oracleText: `原文-${id}`, status: "draft", revision: 1,
    sourceMessageId: "22222222-2222-4222-8222-222222222201",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function renderPanel(saveId: string, conversationId: string, drafts: WorkflowDraft[] = [draft("A")]) {
  const view = render(createElement(OralDecreePanel, {
    open: true,
    saveId,
    conversationId,
    drafts,
    loading: false,
    busy: null,
    failure: null,
    loadError: null,
    onReload: () => {},
    onClose: () => {},
    onUpdate: async () => true,
    onWithdraw: async () => true,
    onReject: async () => true,
  }));
  return { ...view };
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

describe("浏览器存储不可用/配额失败", () => {
  it("setItem 抛 QuotaExceededError：明确提示仅内存，不宣称关闭重开不丢；关闭重开仍可恢复", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });

    const first = renderPanel("save-quota", "conv-a");
    fireEvent.click(within(first.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(first.getByTestId("oral-edit-title"), { target: { value: "配额失败输入" } });
    await waitFor(() => expect(first.getByTestId("oral-storage-warning")).toBeTruthy());
    expect(first.getByTestId("oral-storage-warning").textContent).toContain("刷新");
    expect(first.getByTestId("oral-decree-panel").textContent).not.toContain("会自动保存到本会话");
    first.unmount();

    // 内存兜底：同页面重新打开仍能恢复（不能谎称 sessionStorage 已保存，但内容不丢）
    const second = renderPanel("save-quota", "conv-a");
    await waitFor(() => expect(second.getByTestId("oral-draft-dirty-A")).toBeTruthy());
    fireEvent.click(within(second.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    expect((second.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("配额失败输入");
  });

  it("getItem 也抛错：显示存储不可用提示，编辑仍保留在内存", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const view = renderPanel("save-read-throw", "conv-a");
    fireEvent.click(within(view.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(view.getByTestId("oral-edit-title"), { target: { value: "读失败输入" } });
    await waitFor(() => expect(view.getByTestId("oral-storage-warning").textContent).toContain("浏览器存储"));
    expect((view.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("读失败输入");
  });

  it("内存兜底按存档+会话隔离，不泄露到其他存档", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    const first = renderPanel("save-isolation-1", "conv-a");
    fireEvent.click(within(first.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
    fireEvent.change(first.getByTestId("oral-edit-title"), { target: { value: "档1输入" } });
    first.unmount();

    const other = renderPanel("save-isolation-2", "conv-a");
    expect(other.queryByTestId("oral-draft-dirty-A")).toBeNull();
    other.unmount();

    const back = renderPanel("save-isolation-1", "conv-a");
    return waitFor(() => expect(back.getByTestId("oral-draft-dirty-A")).toBeTruthy()).then(() => {
      fireEvent.click(within(back.getByTestId("oral-draft-A")).getByRole("button", { name: "修改" }));
      expect((back.getByTestId("oral-edit-title") as HTMLInputElement).value).toBe("档1输入");
    });
  });
});
