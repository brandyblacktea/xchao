// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  MeetingWorkflowLinkData,
  MeetingWorkflowStatus,
  ResolutionDraftData,
} from "@/app/court/[saveId]/characters/meeting-types";
import { MeetingWorkflowLink } from "@/app/court/[saveId]/characters/meeting-workflow-link";

/**
 * B 线 T07-P2 独立 UI 契约测试（不连接 A 的 API）。
 * DTO 为本地 mock；真实接入必须等 A 合并并核对字段。
 */

const resolution: ResolutionDraftData = {
  id: "res-1",
  meetingId: "meeting-1",
  summaryId: "summary-1",
  candidateId: "cand-1",
  title: "赈济浙江",
  body: "请拨银十万两赈济浙江",
  sourceMessageIds: ["msg-1", "msg-2"],
  version: 3,
  status: "pending",
  createdAt: "2026-11-01T00:00:00.000Z",
  notice: "待办理，尚未执行",
};

function linkWith(status: MeetingWorkflowStatus | null, extra: Partial<MeetingWorkflowLinkData> = {}): MeetingWorkflowLinkData {
  const workflow = status
    ? {
        id: "wf-1",
        revision: 2,
        status,
        routeMode: extra.workflow?.routeMode ?? ("drafter" as const),
        sourceType: "meeting_resolution" as const,
        sourceResolutionVersion: 3,
        execution: { state: status === "voided" ? ("voided" as const) : status === "executed" ? ("executed" as const) : ("not_started" as const) },
        ...(extra.workflow ?? {}),
      }
    : null;
  return {
    resolutionId: resolution.id,
    source: {
      type: "meeting_resolution",
      meetingId: "meeting-1",
      meetingTitle: "浙江赈济会议",
      resolutionId: resolution.id,
      resolutionVersion: 3,
      candidateId: "cand-1",
      summaryId: "summary-1",
    },
    workflow,
    actions: extra.actions ?? (workflow ? [] : [{ kind: "submit", expectedRevision: 0, enabled: true }]),
    ...extra,
  };
}

function renderLink(link: MeetingWorkflowLinkData | undefined, callbacks: {
  onSubmit?: (input: { resolutionId: string; expectedRevision: number }) => void | Promise<void>;
  onResubmit?: (input: {
    resolutionId: string;
    predecessorWorkflowId: string;
    note: string;
    expectedRevision: number;
  }) => void | Promise<void>;
  onRefresh?: () => void;
} = {}) {
  return render(
    createElement(MeetingWorkflowLink, {
      userId: "user-1",
      saveId: "save-1",
      meetingId: "meeting-1",
      resolution,
      link,
      onSubmit: callbacks.onSubmit,
      onResubmit: callbacks.onResubmit,
      onRefresh: callbacks.onRefresh,
    }),
  );
}

function rejectedLink(): MeetingWorkflowLinkData {
  return linkWith("rejected", {
    workflow: {
      id: "wf-7",
      revision: 2,
      status: "rejected",
      routeMode: "drafter",
      sourceType: "meeting_resolution",
      sourceResolutionVersion: 3,
      execution: { state: "not_started" },
    },
    actions: [{ kind: "resubmit", expectedRevision: 2, enabled: true }],
  } as MeetingWorkflowLinkData);
}

function identityView(link: MeetingWorkflowLinkData | undefined, identity: {
  userId: string;
  saveId: string;
  meetingId: string;
}, callbacks: { onResubmit?: (input: { resolutionId: string; predecessorWorkflowId: string; note: string; expectedRevision: number }) => void | Promise<void> } = {}) {
  return createElement(MeetingWorkflowLink, {
    ...identity,
    resolution,
    link,
    onResubmit: callbacks.onResubmit,
  });
}

beforeEach(() => {
  sessionStorage.clear();
});
afterEach(() => cleanup());

describe("拟旨流转状态与按钮文案", () => {
  it("未交拟旨：保留原决议，按钮明确只是送审，不冒充批准", () => {
    renderLink(linkWith(null));
    expect(screen.getByText(/尚未交拟旨/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /交拟旨（送审，尚未批准）/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /执行/ })).toBeNull();
    expect(screen.queryByText(/已批准/)).toBeNull();
  });

  it("drafter 已批准：只显示等待用印/传达，尚未执行，没有执行入口", () => {
    renderLink(linkWith("approved"));
    expect(screen.getByText(/已批准；等待后续用印\/传达，尚未执行/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /执行/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /交拟旨/ })).toBeNull();
  });

  it("awaiting_seal：与 approved 同样只展示等待后续，不提供执行入口", () => {
    renderLink(linkWith("awaiting_seal"));
    expect(screen.getByText(/已批准；等待后续用印\/传达，尚未执行/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /执行/ })).toBeNull();
  });

  it("rejected：明确修订后重提，显示与旧决议/前驱的关系，不提供原样重交", () => {
    const link = linkWith("rejected", {
      workflow: {
        id: "wf-2",
        revision: 2,
        status: "rejected",
        routeMode: "drafter",
        sourceType: "meeting_resolution",
        sourceResolutionVersion: 3,
        execution: { state: "not_started" },
        predecessor: {
          workflowId: "wf-1",
          revision: 1,
          status: "rejected",
          resolutionVersion: 2,
          reason: "动作不明确",
        },
      },
      actions: [{ kind: "resubmit", expectedRevision: 2, enabled: true }],
    } as MeetingWorkflowLinkData);
    renderLink(link);
    expect(screen.getAllByText(/已驳回；不能原样重交/).length).toBeGreaterThan(0);
    expect(screen.getByText(/前驱：workflow wf-1 · v1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /修订后重提（新版本送审）/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /交拟旨（送审/ })).toBeNull();
  });

  it("withdrawn：可重新提交，仍显示前驱关系", () => {
    const link = linkWith("withdrawn", {
      workflow: {
        id: "wf-3",
        revision: 2,
        status: "withdrawn",
        routeMode: "drafter",
        sourceType: "meeting_resolution",
        sourceResolutionVersion: 3,
        execution: { state: "not_started" },
        predecessor: { workflowId: "wf-2", revision: 1, status: "withdrawn", resolutionVersion: 2 },
      },
      actions: [{ kind: "resubmit", expectedRevision: 2, enabled: true }],
    } as MeetingWorkflowLinkData);
    renderLink(link);
    expect(screen.getAllByText(/已撤回；可重新提交/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /重新提交（新版本送审）/ })).toBeTruthy();
  });

  it("voided：不提供任何重启/执行入口", () => {
    renderLink(linkWith("voided"));
    expect(screen.getByText(/已作废；禁止重启执行/)).toBeTruthy();
    expect(screen.getByText(/不能恢复旧执行资格/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("conflict：显示冲突 code/message，不触发提交", async () => {
    const onSubmit = vi.fn();
    const link = linkWith(null, {
      workflow: {
        id: "wf-4",
        revision: 4,
        status: "awaiting_review",
        routeMode: "drafter",
        sourceType: "meeting_resolution",
        sourceResolutionVersion: 3,
        execution: { state: "not_started" },
        conflict: {
          code: "MEETING_WORKFLOW_STALE",
          message: "会议已有新发言，请重新生成纪要",
          expectedRevision: 3,
          currentRevision: 4,
        },
      },
      actions: [{ kind: "resubmit", expectedRevision: 3, enabled: true }],
    } as MeetingWorkflowLinkData);
    renderLink(link, { onSubmit });
    expect(screen.getByText(/会议或决议已变化/)).toBeTruthy();
    expect(screen.getByText(/MEETING_WORKFLOW_STALE/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /重提|重新提交/ })).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("重复点击、错误与输入保留", () => {
  it("慢提交期间禁用按钮，双击只调用一次", async () => {
    let resolve: () => void = () => {};
    const pending = new Promise<void>((r) => {
      resolve = r;
    });
    const onSubmit = vi.fn(() => pending);
    renderLink(linkWith(null), { onSubmit });
    const button = screen.getByRole("button", { name: /交拟旨/ });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    resolve();
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });

  it("重提失败保留修订说明；重挂载后仍从 sessionStorage 恢复", async () => {
    const onResubmit = vi.fn(async () => {
      throw new Error("会议或决议已变化");
    });
    const link = linkWith("rejected", {
      workflow: {
        id: "wf-5",
        revision: 2,
        status: "rejected",
        routeMode: "drafter",
        sourceType: "meeting_resolution",
        sourceResolutionVersion: 3,
        execution: { state: "not_started" },
      },
      actions: [{ kind: "resubmit", expectedRevision: 2, enabled: true }],
    } as MeetingWorkflowLinkData);
    const first = renderLink(link, { onResubmit });
    const note = screen.getByLabelText(/修订说明/) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "补充赈济对象与数额" } });
    fireEvent.click(screen.getByRole("button", { name: /修订后重提/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("会议或决议已变化"));
    expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).value).toBe("补充赈济对象与数额");

    first.unmount();
    renderLink(link, { onResubmit });
    expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).value).toBe("补充赈济对象与数额");
  });
});

describe("R1 · 修订说明按 user/save/meeting/resolution 隔离", () => {
  it("A→B 不显示 A 的旧说明；A→B→A 回 A 恢复 A 的说明", async () => {
    const link = rejectedLink();
    const a = { userId: "user-1", saveId: "save-1", meetingId: "meeting-A" };
    const b = { userId: "user-1", saveId: "save-1", meetingId: "meeting-B" };
    const view = render(identityView(link, a));
    const areaA = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
    await waitFor(() => expect(areaA.disabled).toBe(false));
    fireEvent.change(areaA, { target: { value: "A 的修订说明" } });

    view.rerender(identityView(link, b));
    const areaB = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
    await waitFor(() => expect(areaB.disabled).toBe(false));
    expect(areaB.value).toBe("");
    fireEvent.change(areaB, { target: { value: "B 的修订说明" } });

    view.rerender(identityView(link, a));
    const back = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
    await waitFor(() => expect(back.disabled).toBe(false));
    expect(back.value).toBe("A 的修订说明");
  });

  it("跨用户/跨存档不串：user-2 或另一个 save 读取为空", async () => {
    const link = rejectedLink();
    const first = { userId: "user-1", saveId: "save-1", meetingId: "meeting-A" };
    const otherUser = { userId: "user-2", saveId: "save-1", meetingId: "meeting-A" };
    const otherSave = { userId: "user-1", saveId: "save-2", meetingId: "meeting-A" };
    const view = render(identityView(link, first));
    const area = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
    await waitFor(() => expect(area.disabled).toBe(false));
    fireEvent.change(area, { target: { value: "只属于 user-1/save-1" } });

    for (const identity of [otherUser, otherSave]) {
      view.rerender(identityView(link, identity));
      const next = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
      await waitFor(() => expect(next.disabled).toBe(false));
      expect(next.value).toBe("");
    }
  });

  it("本地存储不可用时明确告警，不承诺已保存，内存内容仍保留", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      renderLink(rejectedLink());
      const area = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
      await waitFor(() => expect(area.disabled).toBe(false));
      fireEvent.change(area, { target: { value: "未保存但仍在内存" } });
      expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).value).toBe("未保存但仍在内存");
      expect(screen.getByRole("status").textContent).toContain("本地存储");
      expect(screen.getByRole("status").textContent).toContain("尚未保存");
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it("存储写入配额失败：告警且不清空输入", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    try {
      renderLink(rejectedLink());
      const area = (await waitFor(() => screen.getByLabelText(/修订说明/))) as HTMLTextAreaElement;
      await waitFor(() => expect(area.disabled).toBe(false));
      fireEvent.change(area, { target: { value: "写不进去也要保留" } });
      expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).value).toBe("写不进去也要保留");
      expect(screen.getByRole("status").textContent).toContain("写入失败");
    } finally {
      setItem.mockRestore();
    }
  });

  it("A 的提交慢返回在切到 B 后不得在 B 显示错误/说明", async () => {
    let reject: (error: Error) => void = () => {};
    const onResubmit = vi.fn(() => new Promise<void>((_resolve, rej) => { reject = rej; }));
    const link = rejectedLink();
    const a = { userId: "user-1", saveId: "save-1", meetingId: "meeting-A" };
    const b = { userId: "user-1", saveId: "save-1", meetingId: "meeting-B" };
    const view = render(identityView(link, a, { onResubmit }));
    await waitFor(() => expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /修订后重提/ }));
    view.rerender(identityView(link, b, { onResubmit }));
    await waitFor(() => expect(screen.getByLabelText(/修订说明/)).toBeTruthy());
    reject(new Error("A 的旧错误"));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByText("A 的旧错误")).toBeNull();
    expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).value).toBe("");
  });
});

describe("R3 · workflow 动作回包绑定 scope 代次与操作序号", () => {
  it("A→B→A 旧失败不得显示在新一轮 A，旧 finally 不得解除新 pending", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    let resolveSecond: () => void = () => {};
    let call = 0;
    const onResubmit = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
      }
      return new Promise<void>((resolve) => { resolveSecond = resolve; });
    });
    const link = rejectedLink();
    const a = { userId: "user-1", saveId: "save-1", meetingId: "meeting-A" };
    const b = { userId: "user-1", saveId: "save-1", meetingId: "meeting-B" };
    const view = render(identityView(link, a, { onResubmit }));
    await waitFor(() => expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).disabled).toBe(false));
    const button = screen.getByRole("button", { name: /修订后重提/ }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(onResubmit).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);

    view.rerender(identityView(link, b, { onResubmit }));
    await waitFor(() => expect(screen.getByLabelText(/修订说明/)).toBeTruthy());
    view.rerender(identityView(link, a, { onResubmit }));
    await waitFor(() => expect((screen.getByLabelText(/修订说明/) as HTMLTextAreaElement).disabled).toBe(false));
    const button2 = screen.getByRole("button", { name: /修订后重提/ }) as HTMLButtonElement;
    fireEvent.click(button2);
    expect(onResubmit).toHaveBeenCalledTimes(2);
    expect(button2.disabled).toBe(true);

    rejectFirst(new Error("旧 A 失败"));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByText("旧 A 失败")).toBeNull();
    expect(button2.disabled).toBe(true);

    resolveSecond();
    await waitFor(() => expect(button2.disabled).toBe(false));
  });

  it("卸载后旧回包不得更新 DOM（pending/错误）", async () => {
    let reject: (error: Error) => void = () => {};
    const onSubmit = vi.fn(() => new Promise<void>((_resolve, rej) => { reject = rej; }));
    const view = renderLink(linkWith(null), { onSubmit });
    fireEvent.click(screen.getByRole("button", { name: /交拟旨/ }));
    view.unmount();
    reject(new Error("卸载后错误"));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByText("卸载后错误")).toBeNull();
  });

  it("旧成功回包被丢弃时提示安全刷新，不显示失败", async () => {
    let resolveFirst: () => void = () => {};
    let call = 0;
    const onSubmit = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve();
    });
    const link = linkWith(null);
    const a = { userId: "user-1", saveId: "save-1", meetingId: "meeting-A" };
    const b = { userId: "user-1", saveId: "save-1", meetingId: "meeting-B" };
    const view = render(
      createElement(MeetingWorkflowLink, { ...a, resolution, link, onSubmit }),
    );
    fireEvent.click(screen.getByRole("button", { name: /交拟旨/ }));
    view.rerender(createElement(MeetingWorkflowLink, { ...b, resolution, link, onSubmit }));
    view.rerender(createElement(MeetingWorkflowLink, { ...a, resolution, link, onSubmit }));
    await waitFor(() => expect((screen.getByRole("button", { name: /交拟旨/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /交拟旨/ }));
    expect(onSubmit).toHaveBeenCalledTimes(2);
    resolveFirst();
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("重新读取"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("网络失败只作用于当前操作序号", async () => {
    const onSubmit = vi.fn(async () => {
      throw new Error("网络异常");
    });
    renderLink(linkWith(null), { onSubmit });
    fireEvent.click(screen.getByRole("button", { name: /交拟旨/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("网络异常"));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const button = screen.getByRole("button", { name: /交拟旨/ }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
  });
});
