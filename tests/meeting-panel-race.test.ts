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
      onWorkflowSubmit: onSubmit,
    }));
    await waitFor(() => expect(screen.getByText("会议 M3")).toBeTruthy());
    expect(screen.getAllByText("赈济浙江").length).toBeGreaterThan(0);
    expect(screen.getAllByText("请拨银十万两赈济浙江").length).toBeGreaterThan(0);
    const button = screen.getByRole("button", { name: /交拟旨（送审，尚未批准）/ });
    expect(screen.queryByRole("button", { name: /执行/ })).toBeNull();
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ resolutionId: "res-1", expectedRevision: 0 });
  });
});
