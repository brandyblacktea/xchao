// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MeetingWorkflowLinkApiDto } from "@/lib/meeting/meeting-workflow-api";
import {
  MEETING_WORKFLOW_API_AVAILABLE,
  createDisabledMeetingWorkflowTransport,
  mapMeetingWorkflowLinkToUi,
  parseMeetingWorkflowLinkApiDto,
  parseWorkflowLinksFromMeetingDetail,
  scopedMeetingWorkflowKeyId,
} from "@/lib/meeting/meeting-workflow-api";
import { useMeetingWorkflow } from "@/lib/meeting/use-meeting-workflow";

afterEach(() => {
  cleanup();
});

const linkDto: MeetingWorkflowLinkApiDto = {
  resolutionId: "res-1",
  source: {
    type: "meeting_resolution",
    meetingId: "m-1",
    meetingTitle: "浙江赈济",
    resolutionId: "res-1",
    resolutionVersion: 2,
    candidateId: "cand-1",
    summaryId: "sum-1",
  },
  workflow: null,
  actions: [{ kind: "submit", expectedRevision: 0, enabled: true }],
};

describe("meeting-workflow-api · DTO 映射", () => {
  it("合法 wire DTO 映射为 UI props", () => {
    const ui = mapMeetingWorkflowLinkToUi(linkDto);
    expect(ui.resolutionId).toBe("res-1");
    expect(ui.workflow).toBeNull();
    expect(ui.actions[0]?.kind).toBe("submit");
  });

  it("resolutionId 与 source 不一致时 parse 失败", () => {
    expect(parseMeetingWorkflowLinkApiDto({ ...linkDto, resolutionId: "other" })).toBeNull();
  });

  it("从 meeting detail 跳过非法项、保留合法项", () => {
    const mapped = parseWorkflowLinksFromMeetingDetail({
      "res-1": linkDto,
      bad: { resolutionId: "x" },
    });
    expect(mapped?.["res-1"]?.source.meetingTitle).toBe("浙江赈济");
    expect(Object.keys(mapped ?? {})).toEqual(["res-1"]);
  });

  it("A 未合并时 API 不可用且 transport 拒绝写", async () => {
    expect(MEETING_WORKFLOW_API_AVAILABLE).toBe(false);
    const transport = createDisabledMeetingWorkflowTransport();
    const result = await transport.submit(
      { saveId: "s", meetingId: "m", resolutionId: "r", expectedRevision: 0 },
      "key-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("尚未接入");
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("useMeetingWorkflow · R3 幂等与 stale 成功", () => {
  it("scope 切换后旧写回包标记 stale 且不写 failure", async () => {
    const first = deferred<ReturnType<typeof mapMeetingWorkflowLinkToUi>>();
    const transport = {
      submit: vi.fn(() => first.promise.then((link) => ({ ok: true as const, link }))),
      resubmit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    let pending!: Promise<{ ok: boolean; stale?: boolean }>;
    act(() => {
      pending = result.current.submit({ resolutionId: "res-1", expectedRevision: 0 });
    });
    expect(result.current.busy).toBe(true);

    rerender({ meetingId: "meeting-B" });
    rerender({ meetingId: "meeting-A" });

    await act(async () => {
      first.resolve(mapMeetingWorkflowLinkToUi(linkDto));
    });
    const outcome = await pending;

    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(outcome.stale).toBe(true);
    expect(result.current.failure).toBeNull();
  });

  it("同 scope 第二次操作在第一次完成前不会并发写", async () => {
    const slow = deferred<{ ok: true; link: ReturnType<typeof mapMeetingWorkflowLinkToUi> }>();
    const transport = {
      submit: vi.fn(() => slow.promise),
      resubmit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    let first!: Promise<unknown>;
    act(() => {
      first = result.current.submit({ resolutionId: "res-1", expectedRevision: 0 });
    });
    let second!: Promise<unknown>;
    act(() => {
      second = result.current.submit({ resolutionId: "res-1", expectedRevision: 0 });
    });
    expect(transport.submit).toHaveBeenCalledTimes(1);

    await act(async () => {
      slow.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
      await first;
      await second;
    });

    expect(result.current.staleSuccess).toBe(false);
    expect(result.current.failure).toBeNull();
  });

  it("网络失败只作用于当前操作序号", async () => {
    const transport = {
      submit: vi.fn(async () => ({
        ok: false as const,
        status: 500,
        error: "网络异常",
        network: true,
      })),
      resubmit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    await act(async () => {
      const outcome = await result.current.submit({ resolutionId: "res-1", expectedRevision: 0 });
      expect(outcome.ok).toBe(false);
      expect(outcome.stale).toBeUndefined();
    });
    expect(result.current.failure?.message).toContain("网络异常");
    expect(result.current.staleSuccess).toBe(false);
  });

  it("重试失败前复用同一幂等键，成功后换新键", async () => {
    const keys: string[] = [];
    let attempt = 0;
    const transport = {
      submit: vi.fn((_input, key) => {
        keys.push(key);
        attempt += 1;
        if (attempt === 1) {
          return Promise.resolve({
            ok: false as const,
            status: 500,
            error: "暂不可用",
            network: true,
          });
        }
        return Promise.resolve({ ok: true as const, link: mapMeetingWorkflowLinkToUi(linkDto) });
      }),
      resubmit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    await act(async () => {
      await result.current.submit({ resolutionId: "res-1", expectedRevision: 0 });
    });
    await act(async () => {
      await result.current.submit({ resolutionId: "res-1", expectedRevision: 0 });
    });

    expect(keys.length).toBe(2);
    expect(keys[0]).toBe(keys[1]);
    expect(scopedMeetingWorkflowKeyId("res-1", "submit")).toBe("res-1:submit");
  });
});
