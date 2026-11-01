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
