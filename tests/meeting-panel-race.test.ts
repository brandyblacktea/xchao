// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MeetingData } from "@/app/court/[saveId]/characters/meeting-types";
import { MeetingPanel } from "@/app/court/[saveId]/characters/meeting-panel";

/**
 * 跨会议/慢返回：旧会议的回包不得覆盖当前会议。
 * 这是 B 线 meeting-panel 的独立 UI 测试，不连接 A 的 workflow API。
 */

function meeting(id: string, title: string): MeetingData {
  return {
    meeting: {
      id,
      saveId: "save-1",
      kind: "meeting",
      title,
      agenda: null,
      orgRevision: null,
      status: "active",
      version: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
    participants: [],
    rounds: [],
    messages: [],
    summary: null,
    resolutions: [],
    currentRound: null,
    model: { npcChat: true, meetingSummary: true, settingsPath: "/settings/llm" },
  };
}

function workflowMeeting(): MeetingData {
  return {
    ...meeting("m3", "会议 M3"),
    resolutions: [
      {
        id: "res-1",
        meetingId: "m3",
        summaryId: "summary-1",
        candidateId: "cand-1",
        title: "赈济浙江",
        body: "请拨银十万两赈济浙江",
        sourceMessageIds: ["msg-1"],
        version: 2,
        status: "pending",
        createdAt: "2026-11-01T00:00:00.000Z",
        notice: "待办理，尚未执行",
      },
    ],
    workflowLinks: {
      "res-1": {
        resolutionId: "res-1",
        source: {
          type: "meeting_resolution",
          meetingId: "m3",
          meetingTitle: "会议 M3",
          resolutionId: "res-1",
          resolutionVersion: 2,
          candidateId: "cand-1",
          summaryId: "summary-1",
        },
        workflow: null,
        actions: [{ kind: "submit", expectedRevision: 0, enabled: true }],
      },
    },
  };
}

function response(data: MeetingData) {
  return { json: async () => ({ ok: true, data }), ok: true } as Response;
}

let pendingResolvers: Array<(value: Response) => void>;

beforeEach(() => {
  pendingResolvers = [];
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (String(url).includes("/meetings/m1")) {
      return new Promise<Response>((resolve) => pendingResolvers.push(resolve));
    }
    if (String(url).includes("/meetings/m2")) {
      return Promise.resolve(response(meeting("m2", "会议 M2")));
    }
    if (String(url).includes("/meetings/m3")) {
      return Promise.resolve(response(workflowMeeting()));
    }
    return Promise.resolve(response(meeting("m2", "会议 M2")));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MeetingPanel 切换会议", () => {
  it("m1 慢回包在切到 m2 后到达，不覆盖 m2", async () => {
    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "m1" }));
    expect(screen.getByText("正在读取会议…")).toBeTruthy();

    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "m2" }));
    await waitFor(() => expect(screen.getByText("会议 M2")).toBeTruthy());

    // m1 的请求最后才完成；旧实例/旧请求不能把标题写回 m2。
    pendingResolvers.forEach((resolve) => resolve(response(meeting("m1", "旧会议 M1"))));
    await Promise.resolve();
    await waitFor(() => {
      expect(screen.getByText("会议 M2")).toBeTruthy();
      expect(screen.queryByText("旧会议 M1")).toBeNull();
    });
  });

  it("meeting detail 已带 workflowLinks 时，保留原决议并只渲染送审按钮（无执行）", async () => {
    const onSubmit = vi.fn();
    render(createElement(MeetingPanel, {
      saveId: "save-1",
      meetingId: "m3",
      userId: "user-1",
      onWorkflowSubmit: onSubmit,
    }));
    await waitFor(() => expect(screen.getByText("会议 M3")).toBeTruthy());
    expect(screen.getAllByText("赈济浙江").length).toBeGreaterThan(0);
    expect(screen.getAllByText("请拨银十万两赈济浙江").length).toBeGreaterThan(0);
    const button = screen.getByRole("button", { name: /交拟旨（送审，尚未批准）/ });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("button", { name: /执行/ })).toBeNull();
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ resolutionId: "res-1", expectedRevision: 0 });
  });
});

describe("R2 · 旧 POST 在 A→B→A 后不得覆盖", () => {
  it("A 的 POST 在途，切 B 再回 A 读到新数据后，旧 A POST 成功回包被丢弃", async () => {
    let roundsResolve: ((value: Response) => void) | null = null;
    let aLoads = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds")) {
        return new Promise<Response>((resolve) => { roundsResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) {
        aLoads += 1;
        return Promise.resolve(response(meeting("A", aLoads === 1 ? "A 当前" : "A 新数据")));
      }
      if (String(url).includes("/meetings/B")) {
        return Promise.resolve(response(meeting("B", "B 当前")));
      }
      return Promise.resolve(response(meeting("A", "A 当前")));
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(roundsResolve).not.toBeNull());

    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 当前")).toBeTruthy());
    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 新数据")).toBeTruthy());

    // 旧 A POST 现在才成功；epoch/sequence 保护应丢弃它，不能回退到 A 旧界面。
    roundsResolve!(response(meeting("A", "A 旧 POST")));
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("A 新数据")).toBeTruthy();
    expect(screen.queryByText("A 旧 POST")).toBeNull();
  });


  it("自动多轮在途时切会议：旧轮次回包被丢弃", async () => {
    const withRound = meeting("A", "A 自动轮");
    withRound.currentRound = { id: "r1", roundNo: 1, status: "running", queue: ["p1", "p2"], cursor: 0, maxCalls: 2, remaining: 2, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" };
    let nextResolve: ((value: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds/1/next")) {
        return new Promise<Response>((resolve) => { nextResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(withRound));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 自动轮")));
      return Promise.resolve(response(meeting("B", "B 自动轮")));
    }));

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 自动轮")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "自动说完本轮" }));
    await waitFor(() => expect(nextResolve).not.toBeNull());
    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 自动轮")).toBeTruthy());
    nextResolve!(response(withRound));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("B 自动轮")).toBeTruthy();
    expect(screen.queryByText("A 自动轮")).toBeNull();
  });

  it("旧 POST 失败回包在切会议后不显示错误", async () => {
    let roundsReject: ((error: Error) => void) | null = null;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds")) {
        return new Promise<Response>((_resolve, reject) => { roundsReject = reject; });
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(meeting("A", "A 当前")));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 当前")));
      return Promise.resolve(response(meeting("B", "B 当前")));
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(roundsReject).not.toBeNull());
    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 当前")).toBeTruthy());

    roundsReject!(new Error("旧 A 网络失败"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/旧 A 网络失败/)).toBeNull();
    expect(screen.getByText("B 当前")).toBeTruthy();
  });
});

describe("R4 · 发言与暂停 busy 所有权", () => {
  function activeWithRunningRound(): MeetingData {
    const data = meeting("A", "A 发言");
    data.currentRound = {
      id: "r1",
      roundNo: 1,
      status: "running",
      queue: ["p1"],
      cursor: 0,
      maxCalls: 1,
      remaining: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    };
    return data;
  }

  it("发言在途时暂停：旧发言 finally 不得提前解除暂停 busy", async () => {
    let nextResolve: ((value: Response) => void) | null = null;
    let statusResolve: ((value: Response) => void) | null = null;
    const paused = activeWithRunningRound();
    paused.meeting.status = "paused";
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds/1/next")) {
        return new Promise<Response>((resolve) => { nextResolve = resolve; });
      }
      if (init?.method === "POST" && String(url).includes("/status")) {
        return new Promise<Response>((resolve) => { statusResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) {
        return Promise.resolve(response(activeWithRunningRound()));
      }
      return Promise.resolve(response(activeWithRunningRound()));
    }));

    render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 发言")).toBeTruthy());
    const refresh = screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole("button", { name: "下一位" }));
    await waitFor(() => expect(nextResolve).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(statusResolve).not.toBeNull());

    nextResolve!(response(activeWithRunningRound()));
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refresh.disabled).toBe(true);

    statusResolve!(response(paused));
    await waitFor(() => expect(refresh.disabled).toBe(false));
  });

  it("暂停在途时旧发言 finally 结束后仍保持全局 busy 直至暂停完成", async () => {
    let nextResolve: ((value: Response) => void) | null = null;
    let statusResolve: ((value: Response) => void) | null = null;
    const paused = activeWithRunningRound();
    paused.meeting.status = "paused";
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds/1/next")) {
        return new Promise<Response>((resolve) => { nextResolve = resolve; });
      }
      if (init?.method === "POST" && String(url).includes("/status")) {
        return new Promise<Response>((resolve) => { statusResolve = resolve; });
      }
      return Promise.resolve(response(activeWithRunningRound()));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 发言")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "下一位" }));
    await waitFor(() => expect(nextResolve).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(statusResolve).not.toBeNull());
    const refresh = screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);

    nextResolve!(response(activeWithRunningRound()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refresh.disabled).toBe(true);

    statusResolve!(response(paused));
    await waitFor(() => expect(refresh.disabled).toBe(false));
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes("/status")).length).toBe(1);
  });
});

describe("R5 · scope 变更使旧 busy claim 失效", () => {
  it("A POST 悬挂切 B 加载完成后 B 不继承 A 的 busy", async () => {
    let roundsResolve: ((value: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds") && String(url).includes("/meetings/A")) {
        return new Promise<Response>((resolve) => { roundsResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(meeting("A", "A 当前")));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 当前")));
      return Promise.resolve(response(meeting("B", "B 当前")));
    }));

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(roundsResolve).not.toBeNull());
    expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(true);

    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 当前")).toBeTruthy());
    const startB = screen.getByRole("button", { name: "开启一轮依次发言" }) as HTMLButtonElement;
    await waitFor(() => expect(startB.disabled).toBe(false));
    expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("B 新 POST 在途时旧 A 成功/失败/finally 不解锁或污染 B", async () => {
    let aResolve: ((value: Response) => void) | null = null;
    let bResolve: ((value: Response) => void) | null = null;
    let aPost = 0;
    let bPost = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds")) {
        if (String(url).includes("/meetings/A")) {
          aPost += 1;
          return new Promise<Response>((resolve) => { aResolve = resolve; });
        }
        if (String(url).includes("/meetings/B")) {
          bPost += 1;
          return new Promise<Response>((resolve) => { bResolve = resolve; });
        }
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(meeting("A", "A 当前")));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 当前")));
      return Promise.resolve(response(meeting("B", "B 当前")));
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(aResolve).not.toBeNull());

    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(bResolve).not.toBeNull());
    expect(bPost).toBe(1);
    const refresh = screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);

    aResolve!(response(meeting("A", "A 旧 POST 成功")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("B 当前")).toBeTruthy();
    expect(screen.queryByText("A 旧 POST 成功")).toBeNull();
    expect(refresh.disabled).toBe(true);

    bResolve!(response(meeting("B", "B POST 完成")));
    await waitFor(() => expect(refresh.disabled).toBe(false));
    expect(aPost).toBe(1);
  });

  it("切 scope 后旧 A POST 网络失败不在 B 显示错误", async () => {
    let roundsReject: ((error: Error) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds") && String(url).includes("/meetings/A")) {
        return new Promise<Response>((_resolve, reject) => { roundsReject = reject; });
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(meeting("A", "A 当前")));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 当前")));
      return Promise.resolve(response(meeting("B", "B 当前")));
    }));

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(roundsReject).not.toBeNull());
    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 当前")).toBeTruthy());

    roundsReject!(new Error("A 悬挂后失败"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("A 悬挂后失败")).toBeNull();
    expect((screen.getByRole("button", { name: "开启一轮依次发言" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    { label: "meetingId", props: { saveId: "save-1", meetingId: "B", userId: "user-1" } },
    { label: "saveId", props: { saveId: "save-2", meetingId: "A", userId: "user-1" } },
    { label: "userId", props: { saveId: "save-1", meetingId: "A", userId: "user-2" } },
  ])("只改 $label 时清掉旧 busy", async ({ props }) => {
    let roundsResolve: ((value: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds")) {
        return new Promise<Response>((resolve) => { roundsResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(meeting("A", "A 当前")));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 当前")));
      return Promise.resolve(response(meeting("A", "A 当前")));
    }));

    const base = { saveId: "save-1", meetingId: "A", userId: "user-1" };
    const view = render(createElement(MeetingPanel, base));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(roundsResolve).not.toBeNull());

    view.rerender(createElement(MeetingPanel, { ...base, ...props }));
    await waitFor(() => expect(screen.queryByText("正在读取会议…")).toBeNull());
    await waitFor(() => expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("A→B→A：每次 scope 回到 A 都不继承上一段 busy", async () => {
    let postResolve: ((value: Response) => void) | null = null;
    let aLoads = 0;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds")) {
        return new Promise<Response>((resolve) => { postResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) {
        aLoads += 1;
        return Promise.resolve(response(meeting("A", aLoads === 1 ? "A1" : "A2")));
      }
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B1")));
      return Promise.resolve(response(meeting("A", "A1")));
    }));

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(postResolve).not.toBeNull());

    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B1")).toBeTruthy());
    expect((screen.getByRole("button", { name: "开启一轮依次发言" }) as HTMLButtonElement).disabled).toBe(false);

    view.rerender(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A2")).toBeTruthy());
    expect((screen.getByRole("button", { name: "开启一轮依次发言" }) as HTMLButtonElement).disabled).toBe(false);

    postResolve!(response(meeting("A", "A 旧 POST")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("A2")).toBeTruthy();
  });

  it("卸载后旧 POST finally 不触发状态更新", async () => {
    let roundsResolve: ((value: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/rounds")) {
        return new Promise<Response>((resolve) => { roundsResolve = resolve; });
      }
      return Promise.resolve(response(meeting("A", "A 当前")));
    }));

    const view = render(createElement(MeetingPanel, { saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(roundsResolve).not.toBeNull());
    view.unmount();
    roundsResolve!(response(meeting("A", "卸载后回包")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("A 当前")).toBeNull();
  });

  it("父层 key={meetingId} 重挂载：新实例不受旧 POST busy 影响", async () => {
    let aResolve: ((value: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/meetings/A")) {
        return new Promise<Response>((resolve) => { aResolve = resolve; });
      }
      if (String(url).includes("/meetings/A")) return Promise.resolve(response(meeting("A", "A 当前")));
      if (String(url).includes("/meetings/B")) return Promise.resolve(response(meeting("B", "B 当前")));
      return Promise.resolve(response(meeting("B", "B 当前")));
    }));

    const view = render(createElement(MeetingPanel, { key: "A", saveId: "save-1", meetingId: "A", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("A 当前")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "开启一轮依次发言" }));
    await waitFor(() => expect(aResolve).not.toBeNull());

    view.rerender(createElement(MeetingPanel, { key: "B", saveId: "save-1", meetingId: "B", userId: "user-1" }));
    await waitFor(() => expect(screen.getByText("B 当前")).toBeTruthy());
    expect((screen.getByRole("button", { name: "开启一轮依次发言" }) as HTMLButtonElement).disabled).toBe(false);

    aResolve!(response(meeting("A", "旧实例 POST")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("B 当前")).toBeTruthy();
    expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
