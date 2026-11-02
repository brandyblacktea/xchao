// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EdictP2Panel } from "@/app/court/[saveId]/characters/edict-p2-panel";
import type { EdictP2ActionResult, EdictP2View } from "@/lib/workflow/edict-p2";

/** T07-P2 mock UI：拟旨/fast 单项确认，不接 A 线 API。 */

function baseDraftView(overrides: Partial<EdictP2View> = {}): EdictP2View {
  return {
    workflowId: "wf-1",
    revision: 3,
    routeMode: "drafter",
    status: "awaiting_drafter",
    sourceLabel: "本场成谕",
    sourceVersion: "conv:summon:1",
    title: "赈济旨意",
    oracleText: "赈济宣府",
    drafter: { id: "char-1", name: "沈清漪", post: "司礼监掌印", authorityVersion: "org-7" },
    permissions: {
      canDraft: true, canSubmit: true, canConfirmFast: false, canApprove: false,
      canExecute: false, missing: [],
    },
    model: { configured: true },
    draft: {
      currentVersion: 1,
      body: "初稿正文",
      authorKind: "model",
      updatedAt: "2026-11-01T00:00:00.000Z",
      versions: [
        { id: "v1", version: 1, body: "初稿正文", authorKind: "model", authorName: "沈清漪", createdAt: "2026-11-01T00:00:00.000Z" },
      ],
    },
    ...overrides,
  };
}

function fastView(overrides: Partial<EdictP2View> = {}): EdictP2View {
  return {
    workflowId: "wf-fast",
    revision: 5,
    routeMode: "fast",
    status: "awaiting_review",
    sourceLabel: "本条成谕",
    sourceVersion: "msg:1",
    title: "拨款一千两",
    oracleText: "拨款一千两给沈清漪，主办温若兰",
    drafter: null,
    permissions: {
      canDraft: false, canSubmit: false, canConfirmFast: true, canApprove: true,
      canExecute: false, missing: [],
    },
    model: { configured: false },
    draft: null,
    fastAction: {
      type: "拨款", target: "沈清漪", amount: "1000", unit: "两",
      engineAmount: "0.1", engineUnit: "万两", actor: "温若兰",
      argv: ["act", "--type", "拨款", "--target", "沈清漪", "--amount", "0.1", "--actor", "温若兰"],
      sourceTextFp: "src-fp", actionFp: "action-fp-1",
    },
    ...overrides,
  };
}

function renderPanel(view: EdictP2View, callbacks: Record<string, unknown> = {}, scopeKey = "scope-1") {
  const viewObj = render(createElement(EdictP2Panel, { view, scopeKey, ...callbacks }));
  return { ...viewObj, rerenderPanel: (next: EdictP2View, nextCallbacks = callbacks, nextScope = scopeKey) => {
    viewObj.rerender(createElement(EdictP2Panel, { view: next, scopeKey: nextScope, ...nextCallbacks }));
  } };
}

afterEach(() => cleanup());

describe("拟旨权限与手写", () => {
  it("无拟旨权：展示服务端缺权原因，输入/保存/生成禁用，手写也不能绕过", () => {
    const view = baseDraftView({
      drafter: null,
      permissions: {
        canDraft: false, canSubmit: false, canConfirmFast: false, canApprove: false,
        canExecute: false,
        missing: [{ code: "DRAFTER_PERMISSION_REQUIRED", message: "需要拟旨权" }],
      },
    });
    const panel = renderPanel(view);
    expect(panel.getByTestId("edict-p2-permission").textContent).toContain("拟旨权");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-generate") as HTMLButtonElement).disabled).toBe(true);
    expect(panel.queryByRole("button", { name: /执行/ })).toBeNull();
  });

  it("无模型时可手写；空稿不能保存；保存回调带 revision 与草稿版本", async () => {
    const onSaveDraft = vi.fn(async () => ({ ok: true, revision: 3, draftVersion: 2 }) as EdictP2ActionResult);
    const view = baseDraftView({
      model: { configured: false, reason: "未配置模型" },
      draft: null,
    });
    const panel = renderPanel(view, { onSaveDraft });
    expect(panel.getByTestId("edict-p2-model-missing").textContent).toContain("手写稿");
    expect((panel.getByTestId("edict-p2-generate") as HTMLButtonElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "手写拟旨正文" } });
    await waitFor(() => expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 3, body: "手写拟旨正文", baseDraftVersion: 0,
    }));
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已保存"));
  });
});

describe("未保存输入与冲突", () => {
  it("R1：r3/v1 开始编辑后服务端变 r4/v2，保存被暂停且不发送旧输出版本；显式绑定后才用 r4/v2", async () => {
    const onSaveDraft = vi.fn(async () => ({
      ok: false, errorCode: "DRAFT_VERSION_CONFLICT", message: "version conflict",
    }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的未保存稿" } });

    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: {
        currentVersion: 2, body: "服务端新稿", authorKind: "handwritten",
        updatedAt: "2026-11-01T00:00:00.000Z", versions: [],
      },
    }), { onSaveDraft });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("我的未保存稿");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
    // 保存被禁止；不能把旧输入自动搭到 r4/v2 上
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    expect(onSaveDraft).not.toHaveBeenCalled();

    // 显式「保留输入并绑定最新版本」需二次确认
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    expect(panel.getByTestId("edict-p2-rebase-confirm")).toBeTruthy();
    fireEvent.click(panel.getByTestId("edict-p2-rebase-apply"));
    await waitFor(() => expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 4, body: "我的未保存稿", baseDraftVersion: 2,
    }));
  });

  it("切到另一工作流再切回：原未保存输入仍保留；旧回包不覆盖新会话", async () => {
    let resolveOld!: (value: EdictP2ActionResult) => void;
    const oldSave = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveOld = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft: oldSave });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "工作流1输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(oldSave).toHaveBeenCalled());

    const ws2 = baseDraftView({
      workflowId: "wf-2", revision: 1,
      draft: { currentVersion: 1, body: "工作流2稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    });
    panel.rerenderPanel(ws2, { onSaveDraft: oldSave });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("工作流2稿");
    panel.rerenderPanel(baseDraftView(), { onSaveDraft: oldSave });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("工作流1输入");

    // 旧工作流的保存回包迟到：不能覆盖当前工作流 1 的输入/状态
    panel.rerenderPanel(baseDraftView(), { onSaveDraft: oldSave });
    resolveOld({ ok: true, revision: 9, draftVersion: 9 });
    await waitFor(() => expect(panel.queryByTestId("edict-p2-notice")).toBeNull());
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("工作流1输入");
  });

  it("载入历史稿前确认：取消保留输入，确认才覆盖", () => {
    const view = baseDraftView({
      draft: {
        currentVersion: 2, body: "v2", authorKind: "model", updatedAt: "2026-11-01",
        versions: [
          { id: "v1", version: 1, body: "历史稿", authorKind: "model", createdAt: "2026-11-01" },
        ],
      },
    });
    const panel = renderPanel(view);
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "未保存" } });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();
    fireEvent.click(panel.getByTestId("edict-p2-load-cancel"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("未保存");
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    fireEvent.click(panel.getByTestId("edict-p2-load-apply"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("历史稿");
  });
});

describe("R4 绑定确认期间服务端变化", () => {
  it("打开绑定确认后服务端 r5 变化：确认立即取消，保留输入，重新展示最新正文后再确认；保存用新快照", async () => {
    const onSaveDraft = vi.fn(async () => ({ ok: true, revision: 5, draftVersion: 3 }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的本地输入" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端 r4/v2", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    expect(panel.getByTestId("edict-p2-compare-server").textContent).toContain("服务端 r4/v2");
    expect(panel.getByTestId("edict-p2-compare-local").textContent).toContain("我的本地输入");

    // 确认框还开着时服务端再次变化
    panel.rerenderPanel(baseDraftView({
      revision: 5,
      draft: { currentVersion: 3, body: "服务端 r5/v3", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    await waitFor(() => expect(panel.queryByTestId("edict-p2-rebase-confirm")).toBeNull());
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("我的本地输入");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();

    // 重新打开：比较框必须显示 r5 的最新正文，而不是冻结时的 r4
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    expect(panel.getByTestId("edict-p2-compare-server").textContent).toContain("服务端 r5/v3");
    fireEvent.click(panel.getByTestId("edict-p2-rebase-apply"));
    await waitFor(() => expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 5, body: "我的本地输入", baseDraftVersion: 3,
    }));
  });

  it("同 revision 但服务端正文被异常改动：旧确认指纹不匹配，取消并拒绝保存", () => {
    const panel = renderPanel(baseDraftView(), { onSaveDraft: vi.fn() });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的输入" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端 A", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft: vi.fn() });
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端 B（同版本异常改文）", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft: vi.fn() });
    expect(panel.queryByTestId("edict-p2-rebase-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("我的输入");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("确认框打开后取消不丢输入；切换 scope 自动取消", () => {
    const panel = renderPanel(baseDraftView(), {}, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "取消也要保留" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端新稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), {}, "save-a:user-a");
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    fireEvent.click(panel.getByTestId("edict-p2-rebase-cancel"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("取消也要保留");
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端新稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), {}, "save-b:user-a");
    expect(panel.queryByTestId("edict-p2-rebase-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("服务端新稿");
  });
});

describe("R5 scope 隔离", () => {
  it("同 workflowId 不同 scope：旧 scope 未保存稿/错误不在新 scope 展示，切回恢复", () => {
    const view = baseDraftView();
    const viewChanged = baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端新稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    });
    const panel = renderPanel(view, {}, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A scope 未保存" } });
    panel.rerenderPanel(viewChanged, {}, "save-b:user-a");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("服务端新稿");
    expect(panel.queryByTestId("edict-p2-server-changed")).toBeNull();

    panel.rerenderPanel(viewChanged, {}, "save-a:user-a");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("A scope 未保存");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
  });

  it("在途保存回包在 scope 变化后不写入新 scope", async () => {
    let resolveSave!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveSave = resolve; }));
    const view = baseDraftView();
    const panel = renderPanel(view, { onSaveDraft }, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A scope 输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());

    panel.rerenderPanel(baseDraftView(), { onSaveDraft }, "save-b:user-b");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("初稿正文");
    resolveSave({ ok: true, revision: 9, draftVersion: 9 });
    await waitFor(() => expect(panel.queryByTestId("edict-p2-notice")).toBeNull());
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("初稿正文");
  });

  it("fast 本地确认也按 scope 隔离", async () => {
    const onConfirmFast = vi.fn(async () => ({ ok: true }) as EdictP2ActionResult);
    const panel = renderPanel(fastView(), { onConfirmFast }, "save-a:user-a");
    fireEvent.click(panel.getByTestId("edict-p2-fast-confirm"));
    await waitFor(() => expect(panel.getByTestId("edict-p2-fast-confirmed")).toBeTruthy());
    panel.rerenderPanel(fastView(), { onConfirmFast }, "save-b:user-a");
    expect(panel.queryByTestId("edict-p2-fast-confirmed")).toBeNull();
    expect(panel.getByTestId("edict-p2-fast-confirm")).toBeTruthy();
    panel.rerenderPanel(fastView(), { onConfirmFast }, "save-a:user-a");
    expect(panel.getByTestId("edict-p2-fast-confirmed")).toBeTruthy();
  });
});

describe("R6 保存中禁止改稿", () => {
  it("保存在途时历史稿按钮/确认执行入口禁用；成功回包不覆盖已选历史稿", async () => {
    let resolveSave!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveSave = resolve; }));
    const view = baseDraftView({
      draft: {
        currentVersion: 1, body: "初稿正文", authorKind: "model", updatedAt: "2026-11-01",
        versions: [
          { id: "v1", version: 1, body: "历史稿一", authorKind: "model", createdAt: "2026-11-01" },
        ],
      },
    });
    const panel = renderPanel(view, { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "保存中正文" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-load-version-1") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("保存中正文");

    resolveSave({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已保存"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("保存中正文");
  });

  it("回调 reject：保留正文/dirty、解除 busy 并显示错误", async () => {
    const onSaveDraft = vi.fn(async () => ({
      ok: false, errorCode: "DRAFT_VERSION_CONFLICT", message: "conflict",
    }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "失败也不能丢" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(panel.getByTestId("edict-p2-error").textContent).toContain("其他窗口"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("失败也不能丢");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("保存回包与 DTO 先后到达：同 revision 异常改文保留已保存正文并转冲突", async () => {
    let resolveSave!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveSave = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的新正文" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());

    // DTO 先到（服务端同 revision 异常改文），保存回包后到
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "DTO 服务端异常正文", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    resolveSave({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已保存"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("我的新正文");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
  });

  it("scope 变化后的迟到失败/finally 不污染新 scope", async () => {
    let rejectOld!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { rejectOld = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft }, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A 输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());
    panel.rerenderPanel(baseDraftView(), { onSaveDraft }, "save-b:user-b");
    rejectOld({ ok: false, errorCode: "DRAFT_VERSION_CONFLICT", message: "stale" });
    await waitFor(() => expect(panel.queryByTestId("edict-p2-error")).toBeNull());
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("初稿正文");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("R7 同 revision 异常变文（碰撞值）", () => {
  it("server/local 正文碰撞值也直接比较原文，确认失效且不丢输入", () => {
    const panel = renderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "旧稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }));
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "稿件d2ad" } });
    // 服务端同 revision 先变到碰撞值 A，打开绑定确认
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "稿件6uzx", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }));
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    expect(panel.getByTestId("edict-p2-compare-server").textContent).toContain("稿件6uzx");
    // 同 revision/稿次，服务端正文再异常变成碰撞值 B
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "稿件d2ad", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }));
    expect(panel.queryByTestId("edict-p2-rebase-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("稿件d2ad");
    // 服务端正文此时与本地一致，按 R13 可安全跟新；旧确认仍必须被碰撞比较取消
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("R8 其他确认期间禁止编辑", () => {
  it("历史稿确认打开后 textarea 禁用；版本变化取消确认且不丢输入", () => {
    const view = baseDraftView({
      draft: {
        currentVersion: 1, body: "服务端 v1", authorKind: "model", updatedAt: "2026-11-01",
        versions: [{ id: "v1", version: 1, body: "历史稿一", authorKind: "model", createdAt: "2026-11-01" }],
      },
    });
    const panel = renderPanel(view);
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的未保存" } });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "确认打开后的新输入" } });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("我的未保存");

    panel.rerenderPanel(baseDraftView({
      revision: 2,
      draft: { currentVersion: 2, body: "服务端 v2", authorKind: "model", updatedAt: "2026-11-02", versions: [] },
    }));
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("我的未保存");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("重载/重绑确认打开后编辑禁用，取消保留输入", () => {
    const panel = renderPanel(baseDraftView(), {}, "scope-1");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "本地输入" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "服务端新稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), {}, "scope-1");
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(panel.getByTestId("edict-p2-rebase-cancel"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("本地输入");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(false);

    fireEvent.click(panel.getByTestId("edict-p2-reload-server"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(panel.getByTestId("edict-p2-reload-cancel"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("本地输入");
  });
});

describe("R9 真实异常", () => {
  it("Promise.reject 被 catch：显示错误、保留正文/dirty、不产生 unhandled rejection", async () => {
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    const onSaveDraft = vi.fn(() => Promise.reject(new Error("网络异常 boom")));
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "异常也保留" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(panel.getByTestId("edict-p2-error").textContent).toContain("网络异常 boom"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("异常也保留");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(unhandled).not.toHaveBeenCalled());
    window.removeEventListener("unhandledrejection", unhandled);
  });

  it("同步 throw 也被 catch，显示错误并解除 busy", async () => {
    const onSaveDraft = vi.fn(() => { throw new Error("同步 throw"); });
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "同步异常输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(panel.getByTestId("edict-p2-error").textContent).toContain("同步 throw"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("同步异常输入");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("旧 scope 的 reject 不污染新 scope；卸载后 reject 不产生未处理异常", async () => {
    let rejectOld!: (error: Error) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((_resolve, reject) => { rejectOld = reject; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft }, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A 输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());
    panel.rerenderPanel(baseDraftView(), { onSaveDraft }, "save-b:user-b");
    rejectOld(new Error("old scope boom"));
    await waitFor(() => expect(panel.queryByTestId("edict-p2-error")).toBeNull());
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("初稿正文");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
    panel.unmount();

    // 卸载后迟到 reject
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    let rejectUnmounted!: (error: Error) => void;
    const onSave2 = vi.fn(() => new Promise<EdictP2ActionResult>((_r, reject) => { rejectUnmounted = reject; }));
    const second = renderPanel(baseDraftView(), { onSaveDraft: onSave2 }, "save-c:user-c");
    fireEvent.change(second.getByTestId("edict-p2-body"), { target: { value: "卸载输入" } });
    fireEvent.click(second.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSave2).toHaveBeenCalled());
    second.unmount();
    rejectUnmounted(new Error("unmounted boom"));
    await waitFor(() => expect(unhandled).not.toHaveBeenCalled());
    window.removeEventListener("unhandledrejection", unhandled);
  });
});

describe("R10 busy 归属", () => {
  it("A 保存悬挂切 B：B 不继承旧锁可保存；旧 finally 不解锁 B", async () => {
    const resolvers: Array<(value: EdictP2ActionResult) => void> = [];
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolvers.push(resolve); }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft }, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A 输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledTimes(1));

    panel.rerenderPanel(baseDraftView(), { onSaveDraft }, "save-b:user-b");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(false);
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "B 输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledTimes(2));

    // 旧 A 回包先到：只释放 A 的锁，B 仍 busy
    resolvers[0]!({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true));
    resolvers[1]!({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(false));
    expect(onSaveDraft).toHaveBeenCalledTimes(2);
  });

  it("A→B→A：切回 A 仍显示旧锁，旧锁完成前不能启动新 A 请求", async () => {
    let resolveA!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveA = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft }, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A 输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledTimes(1));

    panel.rerenderPanel(baseDraftView(), { onSaveDraft }, "save-b:user-b");
    panel.rerenderPanel(baseDraftView(), { onSaveDraft }, "save-a:user-a");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    expect(onSaveDraft).toHaveBeenCalledTimes(1);
    resolveA({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).disabled).toBe(false));
  });
});

describe("R11 保存与 DTO 竞态", () => {
  it("DTO r5/v3 先到，旧保存回包 r4/v2 后到：保留已保存正文并转冲突，不误称已同步", async () => {
    let resolveSave!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveSave = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "已保存正文" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());

    panel.rerenderPanel(baseDraftView({
      revision: 5,
      draft: { currentVersion: 3, body: "DTO r5 正文", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    resolveSave({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("核对冲突"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("已保存正文");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(panel.getByTestId("edict-p2-notice").textContent).not.toContain("已同步");

    // 后续 r6 DTO 不得替换当前已保存正文
    panel.rerenderPanel(baseDraftView({
      revision: 6,
      draft: { currentVersion: 4, body: "DTO r6 正文", authorKind: "handwritten", updatedAt: "2026-11-02", versions: [] },
    }), { onSaveDraft });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("已保存正文");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
  });

  it("回包先到、DTO 后到更高版本：保留正文并转冲突；显式重载后可干净跟新", async () => {
    const onSaveDraft = vi.fn(async () => ({ ok: true, revision: 4, draftVersion: 2 }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "回包正文" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已保存"));

    panel.rerenderPanel(baseDraftView({
      revision: 5,
      draft: { currentVersion: 3, body: "DTO r5", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("回包正文");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();

    fireEvent.click(panel.getByTestId("edict-p2-reload-server"));
    fireEvent.click(panel.getByTestId("edict-p2-reload-apply"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("DTO r5");
    expect(panel.queryByTestId("edict-p2-server-changed")).toBeNull();
  });

  it("同版本异常改文、保存失败时都不覆盖正文", async () => {
    let resolveSave!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveSave = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "同版本输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalled());
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "同版本异常正文", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    resolveSave({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("核对冲突"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("同版本输入");
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("R13 旧基线相等不等于无冲突", () => {
  it("r3→r4 改回 r3 旧稿：冲突不消失、保存/送审不解禁、不发旧版本请求；r5 到达也不覆盖", async () => {
    const onSaveDraft = vi.fn(async () => ({ ok: true, revision: 5, draftVersion: 3 }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView({
      revision: 3,
      draft: { currentVersion: 1, body: "r3 起始旧稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的中间修改" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "r4 新稿", authorKind: "handwritten", updatedAt: "2026-11-02", versions: [] },
    }), { onSaveDraft });
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();

    // 改回 r3 起始旧稿（与旧 baseServerBody 相等）
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "r3 起始旧稿" } });
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    expect(onSaveDraft).not.toHaveBeenCalled();

    // r5 DTO 到达：不得覆盖玩家改回的正文
    panel.rerenderPanel(baseDraftView({
      revision: 5,
      draft: { currentVersion: 3, body: "r5 新稿", authorKind: "handwritten", updatedAt: "2026-11-03", versions: [] },
    }), { onSaveDraft });
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("r3 起始旧稿");
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
    expect(onSaveDraft).not.toHaveBeenCalled();

    // 只有改回真正当前服务端正文才可跟新/保存，并使用当前 r5/v3 请求
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "r5 新稿" } });
    expect(panel.queryByTestId("edict-p2-server-changed")).toBeNull();
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(false);
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 5, body: "r5 新稿", baseDraftVersion: 3,
    }));
  });

  it("显式重载/重绑/取消：取消保留冲突和输入；重载干净跟新；重绑后保存最新版本", async () => {
    const onSaveDraft = vi.fn(async () => ({ ok: true, revision: 4, draftVersion: 2 }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView({
      revision: 3,
      draft: { currentVersion: 1, body: "r3 旧稿", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "保留输入" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: { currentVersion: 2, body: "r4 新稿", authorKind: "handwritten", updatedAt: "2026-11-02", versions: [] },
    }), { onSaveDraft });
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    fireEvent.click(panel.getByTestId("edict-p2-rebase-cancel"));
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("保留输入");

    fireEvent.click(panel.getByTestId("edict-p2-reload-server"));
    fireEvent.click(panel.getByTestId("edict-p2-reload-apply"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("r4 新稿");
    expect(panel.queryByTestId("edict-p2-server-changed")).toBeNull();

    // 再次冲突后显式重绑保存
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "重绑输入" } });
    panel.rerenderPanel(baseDraftView({
      revision: 5,
      draft: { currentVersion: 3, body: "r5 新稿", authorKind: "handwritten", updatedAt: "2026-11-03", versions: [] },
    }), { onSaveDraft });
    fireEvent.click(panel.getByTestId("edict-p2-rebase-local"));
    fireEvent.click(panel.getByTestId("edict-p2-rebase-apply"));
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 5, body: "重绑输入", baseDraftVersion: 3,
    }));
  });
});

describe("R14 冲突中载入历史稿须确认", () => {
  it("r3→r4 冲突后改回 r3 旧稿：载入不同历史稿须确认，取消保留，确认后载入", () => {
    const view = baseDraftView({
      revision: 3,
      draft: {
        currentVersion: 1, body: "r3 起始旧稿", authorKind: "handwritten", updatedAt: "2026-11-01",
        versions: [
          { id: "v1", version: 1, body: "r3 起始旧稿", authorKind: "handwritten", createdAt: "2026-11-01" },
          { id: "v9", version: 9, body: "历史 v9 正文", authorKind: "model", createdAt: "2026-10-20" },
        ],
      },
    });
    const panel = renderPanel(view);
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "我的中间修改" } });
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: {
        currentVersion: 2, body: "r4 新稿", authorKind: "handwritten", updatedAt: "2026-11-02",
        versions: view.draft!.versions,
      },
    }));
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "r3 起始旧稿" } });
    expect(panel.getByTestId("edict-p2-server-changed")).toBeTruthy();
    expect((panel.getByTestId("edict-p2-save") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(panel.getByTestId("edict-p2-load-version-9"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("r3 起始旧稿");
    fireEvent.click(panel.getByTestId("edict-p2-load-cancel"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("r3 起始旧稿");

    fireEvent.click(panel.getByTestId("edict-p2-load-version-9"));
    fireEvent.click(panel.getByTestId("edict-p2-load-apply"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("历史 v9 正文");
  });

  it("冲突中确认打开后 DTO/本地/目标变化取消；scope 切换取消；干净无冲突仍可便捷载入", () => {
    const base = {
      currentVersion: 2, body: "r4 新稿", authorKind: "handwritten" as const, updatedAt: "2026-11-02",
      versions: [
        { id: "v1", version: 1, body: "r3 起始旧稿", authorKind: "handwritten" as const, createdAt: "2026-11-01" },
        { id: "v9", version: 9, body: "历史 v9", authorKind: "model" as const, createdAt: "2026-10-20" },
      ],
    };
    const panel = renderPanel(baseDraftView({
      revision: 3,
      draft: { ...base, currentVersion: 1, body: "r3 起始旧稿" },
    }));
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "编辑" } });
    panel.rerenderPanel(baseDraftView({ revision: 4, draft: base }));
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "r3 起始旧稿" } });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-9"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();

    panel.rerenderPanel(baseDraftView({
      revision: 5,
      draft: { ...base, body: "r5 新稿", currentVersion: 3 },
    }));
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("r3 起始旧稿");

    fireEvent.click(panel.getByTestId("edict-p2-load-version-9"));
    panel.rerenderPanel(baseDraftView({ revision: 5, draft: base }), {}, "save-b:user-b");
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();

    // 无编辑、无冲突：直接载入，不出确认框
    panel.rerenderPanel(baseDraftView({
      revision: 4,
      draft: base,
    }), {}, "save-clean:user-a");
    fireEvent.click(panel.getByTestId("edict-p2-load-version-9"));
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("历史 v9");
  });
});

describe("R12 历史目标异常变化", () => {
  it("目标历史稿正文被异常修改或移除时取消确认，保留输入", () => {
    const base = {
      currentVersion: 1, body: "服务端 v1", authorKind: "model" as const, updatedAt: "2026-11-01",
      versions: [{ id: "v1", version: 1, body: "历史稿一", authorKind: "model" as const, createdAt: "2026-11-01" }],
    };
    const panel = renderPanel(baseDraftView({ draft: base }));
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "本地输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();
    panel.rerenderPanel(baseDraftView({
      draft: { ...base, versions: [{ ...base.versions[0]!, body: "历史稿被异常改文" }] },
    }));
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("本地输入");

    // 目标被移除
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    panel.rerenderPanel(baseDraftView({ draft: { ...base, versions: [] } }));
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("本地输入");
  });
});

describe("并发保存", () => {
  it("保存在途时第二次点击不重复发请求；回包只收尾一次", async () => {
    let resolveSave!: (value: EdictP2ActionResult) => void;
    const onSaveDraft = vi.fn(() => new Promise<EdictP2ActionResult>((resolve) => { resolveSave = resolve; }));
    const panel = renderPanel(baseDraftView(), { onSaveDraft });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "并发输入" } });
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    fireEvent.click(panel.getByTestId("edict-p2-save"));
    expect(onSaveDraft).toHaveBeenCalledTimes(1);
    resolveSave({ ok: true, revision: 4, draftVersion: 2 });
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已保存"));
  });
});

describe("R2 历史稿送审版本", () => {
  it("载入历史 v1 后即使改回 v1 仍是未保存内容；送御览禁用；保存绑定服务端 v2", async () => {
    const onSaveDraft = vi.fn(async () => ({
      ok: true, revision: 3, draftVersion: 3,
    }) as EdictP2ActionResult);
    const view = baseDraftView({
      draft: {
        currentVersion: 2, body: "服务端v2", authorKind: "model", updatedAt: "2026-11-01",
        versions: [
          { id: "v1", version: 1, body: "历史v1", authorKind: "model", createdAt: "2026-11-01" },
          { id: "v2", version: 2, body: "服务端v2", authorKind: "model", createdAt: "2026-11-01" },
        ],
      },
    });
    const panel = renderPanel(view, { onSaveDraft });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("历史v1");
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(true);

    // 输入一字再删回 v1 完全相同，仍不得当作已保存
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "历史v1X" } });
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "历史v1" } });
    expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(panel.getByTestId("edict-p2-save"));
    await waitFor(() => expect(onSaveDraft).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 3, body: "历史v1", baseDraftVersion: 2,
    }));
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已保存"));

    // 保存成功后服务端 v3 回包才允许送御览
    panel.rerenderPanel(baseDraftView({
      revision: 3,
      draft: { currentVersion: 3, body: "历史v1", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    }), { onSaveDraft });
    await waitFor(() => expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("R3 跨工作流确认", () => {
  it("历史稿覆盖确认框绑定 user/save/workflow；切到 B 后旧确认消失，不能把 A 正文写入 B", () => {
    const viewA = baseDraftView({
      workflowId: "wf-a",
      draft: {
        currentVersion: 2, body: "A 服务端 v2", authorKind: "model", updatedAt: "2026-11-01",
        versions: [{ id: "v1", version: 1, body: "A 历史 v1", authorKind: "model", createdAt: "2026-11-01" }],
      },
    });
    const panel = renderPanel(viewA, {}, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "A 未保存" } });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();

    const viewB = baseDraftView({
      workflowId: "wf-b",
      draft: { currentVersion: 1, body: "B 正文", authorKind: "handwritten", updatedAt: "2026-11-01", versions: [] },
    });
    panel.rerenderPanel(viewB, {}, "save-b:user-b");
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("B 正文");

    // 回到 A：旧确认也已取消，不会自动把 A 历史稿写入任何工作流
    panel.rerenderPanel(viewA, {}, "save-a:user-a");
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("A 未保存");
  });

  it("同一工作流但跨存档（scopeKey 变）也取消旧确认", () => {
    const view = baseDraftView({
      draft: {
        currentVersion: 2, body: "server", authorKind: "model", updatedAt: "2026-11-01",
        versions: [{ id: "v1", version: 1, body: "历史", authorKind: "model", createdAt: "2026-11-01" }],
      },
    });
    const panel = renderPanel(view, {}, "save-a:user-a");
    fireEvent.change(panel.getByTestId("edict-p2-body"), { target: { value: "未保存" } });
    fireEvent.click(panel.getByTestId("edict-p2-load-version-1"));
    expect(panel.getByTestId("edict-p2-load-confirm")).toBeTruthy();
    panel.rerenderPanel(view, {}, "save-b:user-a");
    expect(panel.queryByTestId("edict-p2-load-confirm")).toBeNull();
    // R5：新 scope 不展示旧 scope 的未保存稿，而是服务端正文
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("server");
    panel.rerenderPanel(view, {}, "save-a:user-a");
    expect((panel.getByTestId("edict-p2-body") as HTMLTextAreaElement).value).toBe("未保存");
  });
});

describe("fast 单项确认", () => {
  it("展示单一拨款与玩家/引擎金额；确认绑定 revision+actionFp，旧确认在版本变化后失效", async () => {
    const onConfirmFast = vi.fn(async () => ({ ok: true }) as EdictP2ActionResult);
    const panel = renderPanel(fastView(), { onConfirmFast });
    expect(panel.getByTestId("edict-p2-fast-action").textContent).toContain("1000 两");
    expect(panel.getByTestId("edict-p2-fast-action").textContent).toContain("0.1 万两");
    expect(panel.queryByTestId("edict-p2-fast-approve")).toBeNull();

    fireEvent.click(panel.getByTestId("edict-p2-fast-confirm"));
    await waitFor(() => expect(onConfirmFast).toHaveBeenCalledWith({
      workflowId: "wf-fast", expectedRevision: 5, actionFp: "action-fp-1",
    }));
    await waitFor(() => expect(panel.getByTestId("edict-p2-fast-confirmed")).toBeTruthy());
    expect(panel.getByTestId("edict-p2-fast-approve")).toBeTruthy();

    // revision + 动作指纹变化：旧确认不得沿用
    panel.rerenderPanel(fastView({
      revision: 6,
      fastAction: { ...fastView().fastAction!, actionFp: "action-fp-2" },
    }), { onConfirmFast });
    expect(panel.queryByTestId("edict-p2-fast-confirmed")).toBeNull();
    expect(panel.queryByTestId("edict-p2-fast-approve")).toBeNull();
    expect(panel.getByTestId("edict-p2-fast-confirm")).toBeTruthy();
  });

  it("fast 缺确认权限时只展示原因，不提供确认/执行", () => {
    const view = fastView({
      permissions: {
        canDraft: false, canSubmit: false, canConfirmFast: false, canApprove: false,
        canExecute: false, missing: [{ code: "FAST_CONFIRM_REQUIRED", message: "缺确认" }],
      },
    });
    const panel = renderPanel(view);
    expect(panel.getByTestId("edict-p2-fast-blocked")).toBeTruthy();
    expect(panel.queryByTestId("edict-p2-fast-confirm")).toBeNull();
    expect(panel.queryByRole("button", { name: /执行/ })).toBeNull();
  });
});

describe("批准后等待与不提供执行", () => {
  it("drafter 批准后明确等待用印/传达（尚未执行），无执行入口", () => {
    const view = baseDraftView({
      status: "awaiting_seal",
      permissions: {
        canDraft: false, canSubmit: false, canConfirmFast: false, canApprove: false,
        canExecute: false, missing: [],
      },
      approval: { status: "awaiting_seal", message: "等待用印" },
    });
    const panel = renderPanel(view);
    expect(panel.getByTestId("edict-p2-waiting").textContent).toContain("等待后续用印/传达（尚未执行）");
    expect(panel.queryByRole("button", { name: /执行/ })).toBeNull();
    expect(panel.getByTestId("edict-p2-panel").textContent).not.toContain("立即执行");
  });
});


describe("送御览与退回冲突", () => {
  it("保存稿可送御览；送审回调带 workflow/revision/draftVersion", async () => {
    const onSubmitForReview = vi.fn(async () => ({ ok: true }) as EdictP2ActionResult);
    const panel = renderPanel(baseDraftView(), { onSubmitForReview });
    await waitFor(() => expect((panel.getByTestId("edict-p2-submit") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(panel.getByTestId("edict-p2-submit"));
    await waitFor(() => expect(onSubmitForReview).toHaveBeenCalledWith({
      workflowId: "wf-1", expectedRevision: 3, draftVersion: 1,
    }));
    await waitFor(() => expect(panel.getByTestId("edict-p2-notice").textContent).toContain("已送御览"));
  });

  it("服务端 conflict DTO 原样展示；重试按钮只刷新不覆盖输入", () => {
    const onRetry = vi.fn();
    const view = baseDraftView({
      conflict: { code: "SOURCE_STALE", message: "来源已变化", latestRevision: 4 },
    });
    const panel = renderPanel(view, { onRetry });
    expect(panel.getByTestId("edict-p2-conflict").textContent).toContain("来源已变化");
    expect(panel.getByTestId("edict-p2-conflict").textContent).toContain("最新服务端版本：4");
    fireEvent.click(panel.getByTestId("edict-p2-conflict-retry"));
    expect(onRetry).toHaveBeenCalled();
  });
});
