// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { useOralDecrees } from "@/lib/workflow/use-oral-decrees";
import type { WorkflowDraft } from "@/lib/workflow/client";

/** T07 P1：主入口 summon 成谕 / 次要入口 single_message / 来源标签。 */

const SAVE = "11111111-1111-4111-8111-111111111111";
const CONV = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const M1 = "22222222-2222-4222-8222-222222222201";

function draft(id: string, sourceMessageId: string | null, sourceMode?: "summon" | "single_message"): WorkflowDraft {
  return {
    id, title: `标题-${id}`, oracleText: `原文-${id}`, status: "draft", revision: 1,
    sourceMessageId, sourceMode, updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

let bodies: any[] = [];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  bodies = [];
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" && url.includes("/workflow/oral-decree")) {
      bodies.push(JSON.parse(String(init.body)));
      return response({ ok: true, code: 0, data: draft("new", null, "summon") });
    }
    if (url.includes("/workflow?")) return response({ ok: true, code: 0, data: { drafts: [] } });
    return response({ ok: false, code: 1, error: "unexpected" }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("主入口/次入口请求体", () => {
  it("createSummon 发送 mode=summon 且不绑 sourceMessageId", async () => {
    const { result } = renderHook(() => useOralDecrees(SAVE, CONV));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => { await result.current.createSummon("c1"); });
    expect(bodies[0]).toEqual({ conversationId: CONV, characterId: "c1", mode: "summon" });
  });

  it("createSingle 发送 mode=single_message 并绑 sourceMessageId", async () => {
    const { result } = renderHook(() => useOralDecrees(SAVE, CONV));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => { await result.current.createSingle("c1", M1); });
    expect(bodies[0]).toEqual({
      conversationId: CONV, characterId: "c1", sourceMessageId: M1, mode: "single_message",
    });
  });

  it("主入口 fail closed 时把服务端原因作为 info 返回，不建草稿", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/workflow/oral-decree")) {
        return response({ ok: false, code: 2, error: "未识别到具体交办：这段召见只有「遵旨」等口头回应，请明确要办之事。" }, 400);
      }
      if (url.includes("/workflow?")) return response({ ok: true, code: 0, data: { drafts: [] } });
      return response({ ok: false, code: 1, error: "unexpected" }, 500);
    });
    const { result } = renderHook(() => useOralDecrees(SAVE, CONV));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    let info: any;
    await act(async () => {
      const created = await result.current.createSummon("c1");
      info = created.info;
    });
    expect(info?.message).toContain("未识别到具体交办");
    expect(result.current.drafts).toEqual([]);
  });
});

describe("草稿来源标签", () => {
  it("本场成谕/本条成谕按 sourceMode 或 sourceMessageId 标注", () => {
    const view = render(createElement(OralDecreePanel, {
      open: true, saveId: SAVE, conversationId: CONV,
      drafts: [
        draft("summon", null, "summon"),
        draft("single", M1, "single_message"),
        draft("fallback-summon", null),
        draft("fallback-single", M1),
      ],
      loading: false, busy: null, failure: null, loadError: null,
      onReload: () => {}, onClose: () => {},
      onUpdate: async () => true, onWithdraw: async () => true, onReject: async () => true,
    }));
    expect(view.getByTestId("oral-source-summon").textContent).toBe("本场成谕");
    expect(view.getByTestId("oral-source-single").textContent).toBe("本条成谕");
    expect(view.getByTestId("oral-source-fallback-summon").textContent).toBe("本场成谕");
    expect(view.getByTestId("oral-source-fallback-single").textContent).toBe("本条成谕");
  });
});
