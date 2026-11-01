// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { useOralDecrees } from "@/lib/workflow/use-oral-decrees";
import type { WorkflowDraft } from "@/lib/workflow/client";
import type { WorkflowFailureInfo } from "@/lib/workflow/ui";

/** 真实 hook/界面异步交错测试（C⑩ R1/R2 返修）。 */

const SAVE = "11111111-1111-4111-8111-111111111111";
const CONV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const M1 = "22222222-2222-4222-8222-222222222201";

function draft(id: string, status: string, revision = 1): WorkflowDraft {
  return { id, title: `标题-${id}`, oracleText: `原文-${id}`, status, revision, sourceMessageId: M1, updatedAt: "2026-11-01T00:00:00.000Z" };
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
function response(status: number, body: unknown): Response {
  const fake: FakeResponse = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
  return fake as unknown as Response;
}
function okDrafts(drafts: WorkflowDraft[]): Response {
  return response(200, { ok: true, code: 0, data: { drafts } });
}
function okDraft(item: WorkflowDraft): Response {
  return response(200, { ok: true, code: 0, data: item });
}
function fail(status: number, code: number, error: string, data?: unknown): Response {
  return response(status, { ok: false, code, error, ...(data === undefined ? {} : { data }) });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

type Handler = (url: string, init?: RequestInit) => Promise<Response> | Response;
let handler: Handler;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  handler = async () => response(500, { ok: false, error: "unexpected" });
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("R1：旧请求不能覆盖新状态", () => {
  it("初始 GET 延迟返回空列表，不能覆盖创建后返回的新草稿", async () => {
    const initial = deferred<Response>();
    let gets = 0;
    const created = draft("new", "draft");
    handler = (url, init) => {
      const method = init?.method ?? "GET";
      if (url.includes("/workflow?") && method === "GET") {
        gets += 1;
        return gets === 1 ? initial.promise : okDrafts([created]);
      }
      if (url.includes("/oral-decree")) return okDraft(created);
      return response(500, { ok: false, error: "unexpected" });
    };

    const { result } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(gets).toBe(1)); // 初始 GET 在途

    await act(async () => { await result.current.create("c1", M1); });
    expect(result.current.drafts.map((d) => d.id)).toEqual(["new"]);

    // 旧 GET 迟到：返回空列表，必须被丢弃。
    await act(async () => {
      initial.resolve(okDrafts([]));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.drafts.map((d) => d.id)).toEqual(["new"]));
    expect(result.current.loadError).toBeNull();
  });

  it.each([
    ["修改", "update", draft("d1", "awaiting_review", 2)],
    ["撤回", "withdraw", draft("d1", "withdrawn", 2)],
    ["驳回", "reject", draft("d1", "rejected", 2)],
  ])("旧 GET 迟到不能覆盖%s后的新列表", async (_label, action, next) => {
    const oldList = deferred<Response>();
    let gets = 0;
    handler = (url, init) => {
      const method = init?.method ?? "GET";
      if (url.includes("/workflow?") && method === "GET") {
        gets += 1;
        if (gets === 1) return okDrafts([draft("d1", "draft", 1)]);
        if (gets === 2) return oldList.promise;
        return okDrafts([next]);
      }
      if (url.includes("/draft") || url.includes("/withdraw") || url.includes("/review")) return okDraft(next);
      return response(500, { ok: false, error: "unexpected" });
    };

    const { result } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(result.current.drafts[0]?.status).toBe("draft"));

    // 先发一个旧的 reload（拿旧列表，故意挂起）
    let staleReload: Promise<void>;
    act(() => { staleReload = result.current.reload(); });
    await waitFor(() => expect(gets).toBe(2));

    // 再执行写操作；它自己的新 GET 先返回新状态
    await act(async () => {
      const current = result.current.drafts[0]!;
      if (action === "update") await result.current.update(current, "新标题", "新原文");
      if (action === "withdraw") await result.current.withdraw(current);
      if (action === "reject") await result.current.reject(current);
    });
    await waitFor(() => expect(result.current.drafts[0]?.status).toBe(next.status));

    // 旧 reload 迟到返回旧列表：不能覆盖新状态
    await act(async () => {
      oldList.resolve(okDrafts([draft("d1", "draft", 1)]));
      await staleReload!;
    });
    await waitFor(() => expect(result.current.drafts[0]?.status).toBe(next.status));
  });

  it("切换会话后旧 GET 迟到不能写进新会话，旧写操作收尾也不写", async () => {
    const oldGet = deferred<Response>();
    const oldCreate = deferred<Response>();
    let getsA = 0;
    handler = (url, init) => {
      const method = init?.method ?? "GET";
      const isA = url.includes(encodeURIComponent(CONV_A));
      if (url.includes("/workflow?") && method === "GET") {
        if (isA) {
          getsA += 1;
          return oldGet.promise;
        }
        return okDrafts([draft("b1", "draft")]);
      }
      if (url.includes("/oral-decree")) return oldCreate.promise;
      return response(500, { ok: false, error: "unexpected" });
    };

    const { result, rerender } = renderHook(
      ({ conversationId }) => useOralDecrees(SAVE, conversationId),
      { initialProps: { conversationId: CONV_A } },
    );
    await waitFor(() => expect(getsA).toBe(1));

    let createPromise: Promise<unknown>;
    act(() => { createPromise = result.current.create("c1", M1); });

    // 切到 B：新会话草稿独立加载
    rerender({ conversationId: CONV_B });
    await waitFor(() => expect(result.current.drafts.map((d) => d.id)).toEqual(["b1"]));

    // 旧会话的 GET / 创建收尾迟到，都不能写进 B
    await act(async () => {
      oldGet.resolve(okDrafts([draft("a1", "draft")]));
      oldCreate.resolve(okDraft(draft("a-created", "draft")));
      await createPromise!;
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.drafts.map((d) => d.id)).toEqual(["b1"]));
    expect(result.current.failure).toBeNull();
    expect(result.current.busy).toBeNull();
  });

  it("卸载后迟到的 GET 不写状态、不产生 React 更新告警", async () => {
    const oldGet = deferred<Response>();
    handler = (url, init) => {
      if (url.includes("/workflow?") && (init?.method ?? "GET") === "GET") return oldGet.promise;
      return response(500, { ok: false, error: "unexpected" });
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    unmount();
    await act(async () => {
      oldGet.resolve(okDrafts([draft("late", "draft")]));
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("R2：读取失败与成功空列表分开，可重新加载", () => {
  it("初始 GET 503/网络失败保留读取错误，重试成功后显示真实草稿", async () => {
    let gets = 0;
    let mode: "fail" | "ok" = "fail";
    handler = (url, init) => {
      if (url.includes("/workflow?") && (init?.method ?? "GET") === "GET") {
        gets += 1;
        if (mode === "fail") return fail(503, 4, "服务暂时不可用，请重试");
        return okDrafts([draft("real", "draft")]);
      }
      return response(500, { ok: false, error: "unexpected" });
    };

    const { result } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(result.current.loadError?.kind).toBe("retryable"));
    expect(result.current.drafts).toEqual([]);
    expect(result.current.loading).toBe(false);

    mode = "ok";
    await act(async () => { await result.current.reload(); });
    await waitFor(() => expect(result.current.drafts.map((d) => d.id)).toEqual(["real"]));
    expect(result.current.loadError).toBeNull();
    expect(gets).toBe(2);
  });

  it("成功空列表不是读取失败（无 loadError，drafts 为空）", async () => {
    handler = (url, init) => {
      if (url.includes("/workflow?") && (init?.method ?? "GET") === "GET") return okDrafts([]);
      return response(500, { ok: false, error: "unexpected" });
    };
    const { result } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.drafts).toEqual([]);
    expect(result.current.loadError).toBeNull();
  });

  it("写操作失败不清除读取错误，也不覆盖成功空列表", async () => {
    handler = (url, init) => {
      const method = init?.method ?? "GET";
      if (url.includes("/workflow?") && method === "GET") return fail(503, 4, "读取服务不可用");
      if (url.includes("/oral-decree")) return fail(503, 4, "模型不可用，请重试");
      return response(500, { ok: false, error: "unexpected" });
    };
    const { result } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(result.current.loadError).not.toBeNull());

    await act(async () => { await result.current.create("c1", M1); });
    expect(result.current.loadError).not.toBeNull();
    expect(result.current.failure?.kind).toBe("retryable");
  });

  it("界面：读取错误显示重新加载，不显示「尚无口谕草稿」；成功空列表才显示空态", () => {
    const loadError: WorkflowFailureInfo = { kind: "retryable", message: "读取失败，请重试" };
    const common = {
      drafts: [] as WorkflowDraft[], loading: false, busy: null, failure: null, onClose: () => {},
      onUpdate: async () => true, onWithdraw: async () => true, onReject: async () => true,
    };
    const withError = render(createElement(OralDecreePanel, { ...common, loadError, onReload: () => {} }));
    expect(withError.getByTestId("oral-load-error").textContent).toContain("读取失败");
    expect(withError.getByTestId("oral-reload").textContent).toContain("重新加载");
    expect(withError.queryByText(/尚无口谕草稿/)).toBeNull();
    withError.unmount();

    const empty = render(createElement(OralDecreePanel, { ...common, loadError: null, onReload: () => {} }));
    expect(empty.getByText(/尚无口谕草稿/)).toBeTruthy();
    empty.unmount();
  });
});

describe("幂等重试语义保留", () => {
  it("创建失败后重试复用同一个 Idempotency-Key；成功后清掉", async () => {
    const keys: string[] = [];
    let posts = 0;
    handler = (url, init) => {
      const method = init?.method ?? "GET";
      if (url.includes("/workflow?") && method === "GET") return okDrafts(posts >= 2 ? [draft("new", "draft")] : []);
      if (url.includes("/oral-decree")) {
        posts += 1;
        keys.push(String((init?.headers as Record<string, string> | undefined)?.["idempotency-key"] ?? ""));
        if (posts === 1) return fail(503, 4, "模型不可用，请重试");
        return okDraft(draft("new", "draft"));
      }
      return response(500, { ok: false, error: "unexpected" });
    };
    const { result } = renderHook(() => useOralDecrees(SAVE, CONV_A));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.create("c1", M1); });
    await act(async () => { await result.current.create("c1", M1); });
    expect(posts).toBe(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
    expect(result.current.drafts.map((d) => d.id)).toEqual(["new"]);
  });
});
