// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { approveWorkflowDraft, type WorkflowDraft, type WorkflowPayloadPreview } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";

/** R10：预览 → 显式确认 → 批准必须带 confirmationToken。 */

const SAVE = "11111111-1111-4111-8111-111111111111";

function awaitingDraft(revision = 2, oracleText = "拨款一千两给沈清漪，主办温若兰"): WorkflowDraft {
  return {
    id: "draft-1", title: "拨款谕", oracleText, status: "awaiting_review", revision,
    sourceMessageId: "22222222-2222-4222-8222-222222222201",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function preview(): WorkflowPayloadPreview {
  return {
    kind: "edict",
    argv: ["act", "--type", "拨款", "--target", "沈清漪", "--amount", "0.1", "--actor", "温若兰"],
    text: "旨意：拨款；对象 沈清漪；玩家输入 1000 两；引擎金额 0.1 万两；主办 温若兰",
    input: { amount: "1000", unit: "两" },
    engine: { amount: "0.1", unit: "万两" },
    actor: "温若兰",
    actorSource: "payload",
    notes: ["拨款按 0.1 万两精度实扣"],
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface Mocks {
  previewResponse?: () => Response;
  confirmResponse?: () => Response;
  reviewResponse?: () => Response;
}

function installFetch(mocks: Mocks = {}) {
  const calls: { url: string; body: any; method: string; key: string | null }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const headers = new Headers(init?.headers);
    calls.push({ url, body, method: init?.method ?? "GET", key: headers.get("idempotency-key") });
    if (url.endsWith("/payload/confirm")) {
      return mocks.confirmResponse?.() ?? json({
        ok: true, code: 0,
        data: {
          workflowId: "draft-1", revision: 2, kind: "edict", preview: preview(),
          actionPayload: { argv: preview().argv }, previewPayloadFp: "fp-1",
          confirmationToken: "tok-1", expiresAt: Date.now() + 1800_000,
        },
      });
    }
    if (url.endsWith("/payload")) {
      return mocks.previewResponse?.() ?? json({
        ok: true, code: 0,
        data: {
          workflowId: "draft-1", revision: 2, kind: "edict", preview: preview(),
          actionPayload: { argv: preview().argv }, previewPayloadFp: "fp-1",
        },
      });
    }
    if (url.endsWith("/review")) {
      return mocks.reviewResponse?.() ?? json({
        ok: true, code: 0,
        data: { ...awaitingDraft(3), status: "approved" },
      });
    }
    return json({ ok: false, code: 1, error: "unexpected" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

function renderPanel(drafts: WorkflowDraft[], onReload = vi.fn()) {
  const view = render(createElement(OralDecreePanel, {
    open: true, saveId: SAVE, conversationId: "conv-a", drafts,
    loading: false, busy: null, failure: null, loadError: null,
    onReload, onClose: () => {},
    onUpdate: async () => true, onWithdraw: async () => true, onReject: async () => true,
  }));
  return { ...view, onReload, rerenderPanel: (next: WorkflowDraft[]) => {
    view.rerender(createElement(OralDecreePanel, {
      open: true, saveId: SAVE, conversationId: "conv-a", drafts: next,
      loading: false, busy: null, failure: null, loadError: null,
      onReload, onClose: () => {},
      onUpdate: async () => true, onWithdraw: async () => true, onReject: async () => true,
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
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  clearOralEditBufferMemory();
});

describe("R10 预览 → 确认 → 批准", () => {
  it("未确认时不出现批准入口；预览展示金额/主办/argv；确认后才可批准且批准带 token", async () => {
    const { calls } = installFetch();
    const view = renderPanel([awaitingDraft()]);

    // 未确认：只有预览，没有批准/通过
    expect(view.queryByTestId("oral-approve-draft-1")).toBeNull();
    expect(view.getByTestId("oral-decree-panel").textContent).not.toContain("御览通过");
    fireEvent.click(view.getByTestId("oral-preview-draft-1"));

    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());
    expect(view.getByTestId("oral-payload-preview").textContent).toContain("玩家输入：1000 两");
    expect(view.getByTestId("oral-payload-preview").textContent).toContain("引擎金额：0.1 万两");
    expect(view.getByTestId("oral-payload-actor").textContent).toContain("温若兰");
    expect(view.getByTestId("oral-payload-argv").textContent).toContain("--type 拨款");
    expect(view.queryByTestId("oral-approve-draft-1")).toBeNull();
    const previewCall = calls.find((call) => call.url.endsWith("/payload"));
    expect(previewCall?.body).toEqual({ expectedRevision: 2 });

    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-approve-draft-1")).toBeTruthy());
    const confirmCall = calls.find((call) => call.url.endsWith("/payload/confirm"));
    expect(confirmCall?.body).toEqual({ expectedRevision: 2, previewPayloadFp: "fp-1" });
    expect(view.getByTestId("oral-payload-confirmed").textContent).toContain("已确认");

    fireEvent.click(view.getByTestId("oral-approve-draft-1"));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith("/review"))).toBe(true));
    const reviewCall = calls.find((call) => call.url.endsWith("/review"));
    expect(reviewCall?.method).toBe("POST");
    expect(reviewCall?.body).toEqual({ expectedRevision: 2, action: "approve", confirmationToken: "tok-1" });
    expect(reviewCall?.key).toBeTruthy();
    await waitFor(() => expect(view.onReload).toHaveBeenCalled());
    expect(view.queryByTestId("oral-approve-draft-1")).toBeNull();
    expect(view.getByTestId("oral-decree-panel").textContent).not.toContain("御览通过");
  });

  it("确认 token 缺失时批准 fail closed：不发明细请求，返回 CONFIRMATION_REQUIRED", async () => {
    installFetch();
    const result = await approveWorkflowDraft(SAVE, "draft-1", 2, "", "key-1");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.errorCode).toBe("CONFIRMATION_REQUIRED");
    }
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("revision 或 oracleText 变化清空旧 preview/confirm/token，要求重新预览", async () => {
    const { calls } = installFetch();
    const view = renderPanel([awaitingDraft(2)]);
    fireEvent.click(view.getByTestId("oral-preview-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());
    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-approve-draft-1")).toBeTruthy());

    // 原文与 revision 同时变化
    view.rerenderPanel([awaitingDraft(3, "新的口谕原文：赏赐一百两")]);
    await waitFor(() => expect(view.queryByTestId("oral-approve-draft-1")).toBeNull());
    expect(view.queryByTestId("oral-payload-preview")).toBeNull();
    expect(view.getByTestId("oral-preview-draft-1")).toBeTruthy();

    fireEvent.click(view.getByTestId("oral-preview-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());
    const previewCalls = calls.filter((call) => call.url.endsWith("/payload"));
    expect(previewCalls[previewCalls.length - 1]?.body).toEqual({ expectedRevision: 3 });
    expect(view.queryByTestId("oral-approve-draft-1")).toBeNull();
  });

  it("confirm 返回 PREVIEW_STALE：清空旧预览并提示重新预览", async () => {
    installFetch({
      confirmResponse: () => json({
        ok: false, code: 2, error: "拟执行内容已变化，请重新预览后再确认",
        data: { errorCode: "PREVIEW_STALE" },
      }, 409),
    });
    const view = renderPanel([awaitingDraft()]);
    fireEvent.click(view.getByTestId("oral-preview-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());
    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-error-draft-1")).toBeTruthy());
    expect(view.getByTestId("oral-payload-error-draft-1").textContent).toContain("重新预览");
    expect(view.queryByTestId("oral-payload-preview")).toBeNull();
    expect(view.queryByTestId("oral-approve-draft-1")).toBeNull();
    expect(view.getByTestId("oral-preview-draft-1")).toBeTruthy();
  });

  it("批准被服务端拒绝 CONFIRMATION_REQUIRED：清空 token，提示先重新确认，不显示批准入口", async () => {
    installFetch({
      reviewResponse: () => json({
        ok: false, code: 2, error: "批准前必须确认拟执行内容（缺少确认令牌）。",
        data: { errorCode: "CONFIRMATION_REQUIRED" },
      }, 400),
    });
    const view = renderPanel([awaitingDraft()]);
    fireEvent.click(view.getByTestId("oral-preview-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());
    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-approve-draft-1")).toBeTruthy());
    fireEvent.click(view.getByTestId("oral-approve-draft-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-error-draft-1").textContent).toContain("先"));
    expect(view.queryByTestId("oral-approve-draft-1")).toBeNull();
    expect(view.getByTestId("oral-preview-draft-1")).toBeTruthy();
  });
});
