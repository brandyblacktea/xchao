// @vitest-environment jsdom

import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { EdictPanel } from "@/app/court/[saveId]/edict-panel";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  emit(type: string, data: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const cb of set) cb(ev);
  }

  close(): void {
    this.closed = true;
  }
}

afterEach(() => {
  cleanup();
  FakeEventSource.instances = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("审计第二批 B2-4：EdictPanel 的 EventSource 清理与旬报去重", () => {
  it("组件在下旨途中卸载时立即关闭 EventSource，防止连接泄漏", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const pendingPost = new Promise<Response>(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/edicts/preview")) {
          return Promise.resolve(
            Response.json({
              ok: true,
              data: {
                route: "act",
                source: "regex",
                fields: { type: "拨款", target: "E04", amount: "10", actor: "秦惊鸿" },
                ms: 5,
              },
            }),
          );
        }
        return pendingPost;
      }),
    );

    const view = render(createElement(EdictPanel, { saveId: "save-1" }));
    const input = screen.getByPlaceholderText(/拨银/);
    fireEvent.change(input, { target: { value: "给河工拨款十万两" } });
    fireEvent.click(screen.getByRole("button", { name: "预览解析" }));

    await waitFor(() => {
      expect(screen.getByText(/解析来源/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "确认下旨（推进一旬）" }));
    await waitFor(() => {
      expect(FakeEventSource.instances).toHaveLength(1);
    });
    expect(FakeEventSource.instances[0]!.closed).toBe(false);

    // 切页卸载：必须立刻 close()
    view.unmount();
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
  });

  it("流式推送阶段展示流式旬报；POST 返回终态后关闭连接且页面只渲染一份旬报（无双旬报）", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let resolvePost!: (res: Response) => void;
    const postPromise = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/edicts/preview")) {
          return Promise.resolve(
            Response.json({
              ok: true,
              data: {
                route: "act",
                source: "regex",
                fields: { type: "拨款", target: "E04", amount: "10", actor: "秦惊鸿" },
                ms: 4,
              },
            }),
          );
        }
        return postPromise;
      }),
    );

    render(createElement(EdictPanel, { saveId: "save-2" }));
    fireEvent.change(screen.getByPlaceholderText(/拨银/), { target: { value: "给河工拨款十万两" } });
    fireEvent.click(screen.getByRole("button", { name: "预览解析" }));

    await waitFor(() => {
      expect(screen.getByText(/解析来源/)).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "确认下旨（推进一旬）" }));

    await waitFor(() => {
      expect(FakeEventSource.instances).toHaveLength(1);
    });
    const es = FakeEventSource.instances[0]!;

    // 阶段二 SSE 推来模板旬报
    es.emit("report", { seq: 7, text: "【模板预览】太仓拨银十万两。" });
    await waitFor(() => {
      expect(screen.getByText("旬报（流式推送）")).toBeTruthy();
      expect(screen.getByText("【模板预览】太仓拨银十万两。")).toBeTruthy();
    });

    // POST 阶段三完成返回模型终态旬报
    resolvePost(
      Response.json({
        ok: true,
        code: 0,
        data: {
          code: 0,
          message: "成",
          report: "【最终模型旬报】户部奉旨拨银十万两，河工大兴。",
          reportSrc: "model",
        },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("【最终模型旬报】户部奉旨拨银十万两，河工大兴。")).toBeTruthy();
    });
    // 流式副本不再并存，且连接已及时关闭
    expect(screen.queryByText("旬报（流式推送）")).toBeNull();
    expect(screen.queryByText("【模板预览】太仓拨银十万两。")).toBeNull();
    expect(es.closed).toBe(true);
  });
});
