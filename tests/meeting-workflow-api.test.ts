// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MeetingWorkflowLinkApiDto } from "@/lib/meeting/meeting-workflow-api";
import {
  MEETING_WORKFLOW_API_AVAILABLE,
  buildMeetingWorkflowWriteIdentity,
  createDisabledMeetingWorkflowTransport,
  mapMeetingWorkflowLinkToUi,
  normalizeMeetingWorkflowNote,
  parseMeetingWorkflowLinkApiDto,
  parseWorkflowLinksFromMeetingDetail,
  scopedMeetingWorkflowKeyId,
  meetingWorkflowWriteOutcomeUnknown,
  meetingWorkflowWriteRotatesIdempotencyKey,
  type MeetingWorkflowWriteResult,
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
    const mapped = parseWorkflowLinksFromMeetingDetail(
      {
        "res-1": linkDto,
        bad: { resolutionId: "x" },
      },
      { meetingId: "m-1" },
    );
    expect(mapped?.["res-1"]?.source.meetingTitle).toBe("浙江赈济");
    expect(Object.keys(mapped ?? {})).toEqual(["res-1"]);
  });

  it("外层 key 与内层 resolutionId 不一致时整条丢弃", () => {
    const r1Dto = { ...linkDto, resolutionId: "res-1", source: { ...linkDto.source, resolutionId: "res-1" } };
    const mapped = parseWorkflowLinksFromMeetingDetail(
      { "res-2": r1Dto },
      { meetingId: "m-1" },
    );
    expect(mapped).toBeUndefined();
  });

  it("source.meetingId 与会议上下文不一致时丢弃，防跨会议串链", () => {
    const mapped = parseWorkflowLinksFromMeetingDetail(
      { "res-1": linkDto },
      { meetingId: "other-meeting" },
    );
    expect(mapped).toBeUndefined();
  });

  it("awaiting_seal 状态可解析", () => {
    const dto = parseMeetingWorkflowLinkApiDto({
      ...linkDto,
      workflow: {
        id: "wf-seal",
        revision: 1,
        status: "awaiting_seal",
        routeMode: "drafter",
        sourceType: "meeting_resolution",
        sourceResolutionVersion: 2,
        execution: { state: "waiting_seal" },
      },
    });
    expect(dto?.workflow?.status).toBe("awaiting_seal");
  });

  it("409 类失败应轮换幂等键", () => {
    expect(
      meetingWorkflowWriteRotatesIdempotencyKey({
        ok: false,
        status: 409,
        error: "conflict",
      }),
    ).toBe(true);
    expect(
      meetingWorkflowWriteRotatesIdempotencyKey({
        ok: false,
        status: 500,
        error: "network",
        network: true,
      }),
    ).toBe(false);
  });

  it("网络/5xx 视为结果未知，409 不算未知", () => {
    expect(
      meetingWorkflowWriteOutcomeUnknown({
        ok: false,
        status: 500,
        error: "x",
        network: true,
      }),
    ).toBe(true);
    expect(
      meetingWorkflowWriteOutcomeUnknown({
        ok: false,
        status: 409,
        error: "conflict",
      }),
    ).toBe(false);
  });

  it("原请求身份随 note、前驱、来源版本变化", () => {
    const base = {
      userId: "u1",
      saveId: "s1",
      meetingId: "m1",
      resolutionId: "r1",
      kind: "resubmit" as const,
      expectedRevision: 1,
      sourceResolutionVersion: 2,
      predecessorWorkflowId: "wf-old",
    };
    const a = buildMeetingWorkflowWriteIdentity({ ...base, note: "说明甲" });
    const b = buildMeetingWorkflowWriteIdentity({ ...base, note: "说明乙" });
    const c = buildMeetingWorkflowWriteIdentity({ ...base, note: "说明甲" });
    expect(a).not.toBe(b);
    expect(a).toBe(c);
    expect(
      buildMeetingWorkflowWriteIdentity({ ...base, predecessorWorkflowId: "wf-other" }),
    ).not.toBe(a);
    expect(
      buildMeetingWorkflowWriteIdentity({ ...base, sourceResolutionVersion: 3, note: "说明甲" }),
    ).not.toBe(a);
    expect(normalizeMeetingWorkflowNote("  甲\u00a0乙  ")).toBe("甲\u00a0乙");
    expect(
      buildMeetingWorkflowWriteIdentity({ ...base, note: "甲  乙" }),
    ).not.toBe(buildMeetingWorkflowWriteIdentity({ ...base, note: "甲 乙" }));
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

function identityParts(overrides?: Partial<Parameters<typeof buildMeetingWorkflowWriteIdentity>[0]>) {
  return buildMeetingWorkflowWriteIdentity({
    userId: "user-1",
    saveId: "save-1",
    meetingId: "m-1",
    resolutionId: "res-1",
    kind: "submit",
    expectedRevision: 0,
    sourceResolutionVersion: 2,
    ...overrides,
  });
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
      pending = result.current.submit({
        resolutionId: "res-1",
        expectedRevision: 0,
        sourceResolutionVersion: 2,
      });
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
      first = result.current.submit({ resolutionId: "res-1", expectedRevision: 0, sourceResolutionVersion: 2 });
    });
    let second!: Promise<unknown>;
    act(() => {
      second = result.current.submit({ resolutionId: "res-1", expectedRevision: 0, sourceResolutionVersion: 2 });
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
      const outcome = await result.current.submit({ resolutionId: "res-1", expectedRevision: 0, sourceResolutionVersion: 2 });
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
      await result.current.submit({ resolutionId: "res-1", expectedRevision: 0, sourceResolutionVersion: 2 });
    });
    await act(async () => {
      await result.current.submit({ resolutionId: "res-1", expectedRevision: 0, sourceResolutionVersion: 2 });
    });

    expect(keys.length).toBe(2);
    expect(keys[0]).toBe(keys[1]);
    expect(scopedMeetingWorkflowKeyId("res-1", "submit", 0)).toBe("res-1:submit:0");
  });

  it("409 后 expectedRevision 变更须使用新幂等键，同 revision 网络重试仍复用", async () => {
    const keys: string[] = [];
    const transport = {
      submit: vi.fn((_input, key) => {
        keys.push(key);
        const attempt = keys.length;
        if (attempt === 1) {
          return Promise.resolve({
            ok: false as const,
            status: 409,
            error: "修订冲突",
            errorCode: "MEETING_WORKFLOW_REVISION_CONFLICT" as const,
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
      await result.current.submit({ resolutionId: "res-1", expectedRevision: 1, sourceResolutionVersion: 2 });
    });
    await act(async () => {
      await result.current.submit({ resolutionId: "res-1", expectedRevision: 2, sourceResolutionVersion: 2 });
    });

    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("结果未知后改 note 再 resubmit 须对账，不得复用原键", async () => {
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return Promise.resolve({
          ok: false as const,
          status: 500,
          error: "网络异常",
          network: true,
        });
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    const resubmitBase = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "说明 A" });
    });
    expect(result.current.pendingWrite?.kind).toBe("resubmit");
    expect(keys.length).toBe(1);

    await act(async () => {
      const outcome = await result.current.resubmit({ ...resubmitBase, note: "说明 B" });
      expect(outcome.needsReconciliation).toBe(true);
    });
    expect(transport.resubmit).toHaveBeenCalledTimes(1);
    expect(keys.length).toBe(1);
  });

  it("结果未知后同 note 重试复用键", async () => {
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return Promise.resolve({
          ok: false as const,
          status: 503,
          error: "暂不可用",
          network: true,
        });
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    const input = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      note: "同一段说明",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    await act(async () => {
      await result.current.resubmit(input);
    });
    await act(async () => {
      result.current.reconcilePendingWrite();
      await result.current.resubmit(input);
    });
    expect(keys.length).toBe(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("放弃 pending 后同正文使用新幂等键", async () => {
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return Promise.resolve({
          ok: false as const,
          status: 500,
          error: "网络",
          network: true,
        });
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    const input = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      note: "说明",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    await act(async () => {
      await result.current.resubmit(input);
    });
    await act(async () => {
      result.current.abandonPendingWrite();
      await result.current.resubmit(input);
    });
    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("不同 identity 在无 pending 时使用不同幂等键", async () => {
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return Promise.resolve({ ok: true as const, link: mapMeetingWorkflowLinkToUi(linkDto) });
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    await act(async () => {
      await result.current.resubmit({
        resolutionId: "res-1",
        predecessorWorkflowId: "wf-1",
        note: "甲",
        expectedRevision: 1,
        sourceResolutionVersion: 2,
      });
    });
    await act(async () => {
      await result.current.resubmit({
        resolutionId: "res-1",
        predecessorWorkflowId: "wf-1",
        note: "乙",
        expectedRevision: 1,
        sourceResolutionVersion: 2,
      });
    });
    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(identityParts({ kind: "submit" })).not.toBe(
      identityParts({ kind: "resubmit", note: "x", predecessorWorkflowId: "p" }),
    );
  });

  it("观察：中间空白不同则 identity 与幂等键均不同", async () => {
    const keys: string[] = [];
    const bodies: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input, key) => {
        keys.push(key);
        bodies.push(input.note);
        return Promise.resolve({
          ok: false as const,
          status: 500,
          error: "网络",
          network: true,
        });
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    const base = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    await act(async () => {
      await result.current.resubmit({ ...base, note: "甲  乙" });
    });
    await act(async () => {
      result.current.abandonPendingWrite();
      await result.current.resubmit({ ...base, note: "甲 乙" });
    });

    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(bodies).toEqual(["甲  乙", "甲 乙"]);
  });

  it("A→B→A：结果未知 pending 与幂等键在回到 A 时恢复", async () => {
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return Promise.resolve({
          ok: false as const,
          status: 503,
          error: "未知",
          network: true,
        });
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    const input = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      note: "待对账说明",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    await act(async () => {
      await result.current.resubmit(input);
    });
    expect(result.current.pendingWrite?.kind).toBe("resubmit");
    const keyOnA = keys[0]!;

    rerender({ meetingId: "meeting-B" });
    expect(result.current.pendingWrite).toBeNull();

    rerender({ meetingId: "meeting-A" });
    expect(result.current.pendingWrite?.kind).toBe("resubmit");

    await act(async () => {
      await result.current.resubmit(input);
    });
    expect(keys.length).toBe(2);
    expect(keys[1]).toBe(keyOnA);
  });

  it("A 在途→B→未知回包→A：保守 pending，不同正文不得二次发送", async () => {
    const keys: string[] = [];
    const slow = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return slow.promise;
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    const base = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    let inFlight!: Promise<unknown>;
    act(() => {
      inFlight = result.current.resubmit({ ...base, note: "说明 A" });
    });
    expect(result.current.busy).toBe(true);
    expect(transport.resubmit).toHaveBeenCalledTimes(1);
    const keyOnA = keys[0]!;

    rerender({ meetingId: "meeting-B" });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.busy).toBe(false);

    await act(async () => {
      slow.resolve({
        ok: false as const,
        status: 503,
        error: "未知",
        network: true,
      });
      await inFlight;
    });

    rerender({ meetingId: "meeting-A" });
    expect(result.current.pendingWrite?.kind).toBe("resubmit");
    expect(result.current.failure?.message).toContain("未知");

    await act(async () => {
      const outcome = await result.current.resubmit({ ...base, note: "说明 B" });
      expect(outcome.needsReconciliation).toBe(true);
    });
    expect(transport.resubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.resubmit({ ...base, note: "说明 A" });
    });
    expect(transport.resubmit).toHaveBeenCalledTimes(2);
    expect(keys[1]).toBe(keyOnA);
  });

  it("A 在途→B→A→未知回包：回到 A 仍受保护，B UI 不受污染", async () => {
    const slow = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn(() => slow.promise),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    const input = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      note: "在途说明",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    let inFlight!: Promise<unknown>;
    act(() => {
      inFlight = result.current.resubmit(input);
    });

    rerender({ meetingId: "meeting-B" });
    expect(result.current.failure).toBeNull();

    rerender({ meetingId: "meeting-A" });
    expect(result.current.pendingWrite?.kind).toBe("resubmit");
    expect(result.current.busy).toBe(true);

    await act(async () => {
      slow.resolve({
        ok: false as const,
        status: 500,
        error: "网络",
        network: true,
      });
      await inFlight;
    });

    expect(result.current.failure?.message).toContain("网络");
    expect(result.current.pendingWrite?.kind).toBe("resubmit");

    rerender({ meetingId: "meeting-B" });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();
  });

  it("A→B→A 未回包：pending/busy 仍在，改正文 needsReconciliation 且不二次调用", async () => {
    const keys: string[] = [];
    const slow = deferred<{ ok: true; link: ReturnType<typeof mapMeetingWorkflowLinkToUi> }>();
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input, key) => {
        keys.push(key);
        return slow.promise;
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    const base = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    act(() => {
      void result.current.resubmit({ ...base, note: "说明 A" });
    });
    const keyOnA = keys[0]!;

    rerender({ meetingId: "meeting-B" });
    rerender({ meetingId: "meeting-A" });

    expect(result.current.pendingWrite?.kind).toBe("resubmit");
    expect(result.current.busy).toBe(true);

    await act(async () => {
      const outcome = await result.current.resubmit({ ...base, note: "说明 B" });
      expect(outcome.needsReconciliation).toBe(true);
    });
    expect(transport.resubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      const blocked = await result.current.resubmit({ ...base, note: "说明 A" });
      expect(blocked.ok).toBe(false);
    });
    expect(transport.resubmit).toHaveBeenCalledTimes(1);
    expect(keys).toEqual([keyOnA]);
  });

  it("A 在途→B→未知回包（仍在 B 视图）→回 A：scoped pending/failure 对齐", async () => {
    const slow = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn(() => slow.promise),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    const input = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      note: "scoped 未知",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    let inFlight!: Promise<unknown>;
    act(() => {
      inFlight = result.current.resubmit(input);
    });

    rerender({ meetingId: "meeting-B" });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();
    expect(result.current.busy).toBe(false);

    await act(async () => {
      slow.resolve({
        ok: false as const,
        status: 503,
        error: "B 视图外回包",
        network: true,
      });
      await inFlight;
    });

    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();
    expect(result.current.busy).toBe(false);

    rerender({ meetingId: "meeting-A" });
    expect(result.current.pendingWrite?.kind).toBe("resubmit");
    expect(result.current.failure?.message).toContain("B 视图外回包");
    expect(result.current.busy).toBe(false);
  });

  it("迟到成功只清除所属 scope 的 pending，不误清后续操作", async () => {
    const first = deferred<{ ok: true; link: ReturnType<typeof mapMeetingWorkflowLinkToUi> }>();
    let submitCalls = 0;
    const transport = {
      submit: vi.fn(() => {
        submitCalls += 1;
        if (submitCalls === 1) {
          return first.promise;
        }
        return Promise.resolve({ ok: true as const, link: mapMeetingWorkflowLinkToUi(linkDto) });
      }),
      resubmit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    act(() => {
      void result.current.submit({
        resolutionId: "res-1",
        expectedRevision: 0,
        sourceResolutionVersion: 2,
      });
    });

    rerender({ meetingId: "meeting-B" });
    await act(async () => {
      await result.current.submit({
        resolutionId: "res-1",
        expectedRevision: 0,
        sourceResolutionVersion: 2,
      });
    });
    expect(result.current.busy).toBe(false);

    rerender({ meetingId: "meeting-A" });
    await act(async () => {
      first.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
    });

    await act(async () => {
      await result.current.submit({
        resolutionId: "res-1",
        expectedRevision: 0,
        sourceResolutionVersion: 2,
      });
    });
    expect(transport.submit).toHaveBeenCalledTimes(3);
  });

  it("A1 在途→切 B 并发 B1→回 A→显式放弃 A1→A2 pending→A1 迟到成功：A2 pending 不被清空", async () => {
    const a1 = deferred<{ ok: true; link: ReturnType<typeof mapMeetingWorkflowLinkToUi> }>();
    const b1 = deferred<{ ok: true; link: ReturnType<typeof mapMeetingWorkflowLinkToUi> }>();
    const a2 = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string) => {
        keys.push(key);
        if (input.note === "A1") return a1.promise;
        if (input.note === "B1") return b1.promise;
        return a2.promise;
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    const base = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    let a1Promise!: Promise<unknown>;
    act(() => {
      a1Promise = result.current.resubmit({ ...base, note: "A1" });
    });
    const a1Key = keys[0]!;
    expect(result.current.busy).toBe(true);

    // A1 仍在途，切 B 并发 B1
    rerender({ meetingId: "meeting-B" });
    expect(result.current.busy).toBe(false);
    let b1Promise!: Promise<unknown>;
    act(() => {
      b1Promise = result.current.resubmit({ ...base, note: "B1" });
    });
    await act(async () => {
      b1.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
      await b1Promise;
    });
    expect(result.current.busy).toBe(false);

    // 回到 A：A1 的 pending/busy 仍在；显式放弃后才允许发 A2
    rerender({ meetingId: "meeting-A" });
    expect(result.current.busy).toBe(true);
    act(() => {
      result.current.abandonPendingWrite();
    });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.busy).toBe(false);

    let a2Promise!: Promise<unknown>;
    act(() => {
      a2Promise = result.current.resubmit({ ...base, note: "A2" });
    });
    const a2Key = keys[2]!;
    expect(a2Key).not.toBe(a1Key);
    await act(async () => {
      a2.resolve({ ok: false, status: 503, error: "A2 未知", network: true });
      await a2Promise;
    });

    // 必须先断言 A2 pending 已存在，再让 A1 迟到
    expect(result.current.pendingWrite?.identity).toContain("A2");
    expect(result.current.pendingWrite?.identity).not.toContain("A1");
    expect(result.current.failure?.message).toContain("A2 未知");

    await act(async () => {
      a1.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
      await a1Promise;
    });

    // A1 迟到成功只属于旧操作，不能清空 A2 的 pending/failure/key
    expect(result.current.pendingWrite?.identity).toContain("A2");
    expect(result.current.failure?.message).toContain("A2 未知");
    expect(result.current.busy).toBe(false);

    // A2 同 identity 重试仍复用 A2 的键（未被 A1 迟到清掉）
    await act(async () => {
      await result.current.resubmit({ ...base, note: "A2" });
    });
    expect(transport.resubmit).toHaveBeenCalledTimes(4);
    expect(keys[3]).toBe(a2Key);
  });

  it("A1 迟到结果未知不能覆盖 A2 pending/failure；同 identity 新操作也不被清", async () => {
    const a1 = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const a2 = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string) => {
        keys.push(key);
        return input.note === "A1" ? a1.promise : a2.promise;
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );
    const base = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
    };

    let a1Promise!: Promise<unknown>;
    act(() => { a1Promise = result.current.resubmit({ ...base, note: "A1" }); });
    rerender({ meetingId: "meeting-B" });
    rerender({ meetingId: "meeting-A" });
    act(() => { result.current.abandonPendingWrite(); });

    let a2Promise!: Promise<unknown>;
    act(() => { a2Promise = result.current.resubmit({ ...base, note: "A2" }); });
    const a2Key = keys[1]!;
    await act(async () => {
      a2.resolve({ ok: false, status: 503, error: "A2 未知", network: true });
      await a2Promise;
    });
    expect(result.current.pendingWrite?.identity).toContain("A2");

    await act(async () => {
      a1.resolve({ ok: false, status: 503, error: "A1 迟到未知", network: true });
      await a1Promise;
    });
    expect(result.current.pendingWrite?.identity).toContain("A2");
    expect(result.current.failure?.message).toContain("A2 未知");
    expect(result.current.failure?.message).not.toContain("A1 迟到未知");

    await act(async () => {
      await result.current.resubmit({ ...base, note: "A2" });
    });
    expect(keys[2]).toBe(a2Key);
  });

  it("A1 放弃后 A2 与 A1 同 identity：A1 迟到成功仍不清 A2 pending/新键", async () => {
    const a1 = deferred<{ ok: true; link: ReturnType<typeof mapMeetingWorkflowLinkToUi> }>();
    const a2 = deferred<{ ok: false; status: number; error: string; network: boolean }>();
    const keys: string[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((_input: unknown, key: string) => {
        keys.push(key);
        return keys.length === 1 ? a1.promise : a2.promise;
      }),
    };
    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );
    const base = {
      resolutionId: "res-1",
      predecessorWorkflowId: "wf-1",
      expectedRevision: 1,
      sourceResolutionVersion: 2,
      note: "同 identity",
    };
    let a1Promise!: Promise<unknown>;
    act(() => { a1Promise = result.current.resubmit(base); });
    const oldKey = keys[0]!;
    rerender({ meetingId: "meeting-B" });
    rerender({ meetingId: "meeting-A" });
    act(() => { result.current.abandonPendingWrite(); });

    let a2Promise!: Promise<unknown>;
    act(() => { a2Promise = result.current.resubmit(base); });
    const newKey = keys[1]!;
    expect(newKey).not.toBe(oldKey);

    await act(async () => {
      a2.resolve({ ok: false, status: 503, error: "同 identity 未知", network: true });
      await a2Promise;
    });
    expect(result.current.pendingWrite?.identity).toContain("同 identity");

    await act(async () => {
      a1.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
      await a1Promise;
    });
    expect(result.current.pendingWrite?.identity).toContain("同 identity");
    expect(result.current.failure?.message).toContain("同 identity 未知");

    await act(async () => {
      await result.current.resubmit(base);
    });
    expect(keys[2]).toBe(newKey);
  });

  type AbandonA2Mode = "none" | "success" | "unknown";
  type OldResultMode = "success" | "unknown" | "definitive_failure";
  const abandonRows = (["none", "success", "unknown"] as const).flatMap((a2) =>
    (["success", "unknown", "definitive_failure"] as const).flatMap((oldResult) =>
      (a2 === "unknown" ? ([false, true] as const) : ([false] as const)).flatMap((sameIdentity) =>
        ([false, true] as const).map((resolveInB) => ({ a2, oldResult, sameIdentity, resolveInB })),
      ),
    ),
  );

  it.each(abandonRows)(
    "abandon 后 A1 迟到：a2=$a2 same=$sameIdentity old=$oldResult resolveInB=$resolveInB 不回填/不清 A2",
    async (row) => {
      const a1 = deferred<MeetingWorkflowWriteResult>();
      const b1 = deferred<MeetingWorkflowWriteResult>();
      const a2 = deferred<MeetingWorkflowWriteResult>();
      const calls: { note: string; key: string }[] = [];
      const transport = {
        submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
        resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
          calls.push({ note: input.note ?? "", key });
          if (calls.length === 1) return a1.promise;
          if (input.note === "B1") return b1.promise;
          if (calls.length === 3 && row.a2 !== "none") return a2.promise;
          return Promise.resolve({ ok: true as const, link: mapMeetingWorkflowLinkToUi(linkDto) });
        }),
      };

      const { result, rerender } = renderHook(
        (props: { meetingId: string }) =>
          useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
        { initialProps: { meetingId: "meeting-A" } },
      );
      const base = {
        resolutionId: "res-1",
        predecessorWorkflowId: "wf-1",
        expectedRevision: 1,
        sourceResolutionVersion: 2,
      };
      const a1Note = "A1";
      const a2Note = row.sameIdentity ? "A1" : "A2";

      let a1Promise!: Promise<unknown>;
      act(() => { a1Promise = result.current.resubmit({ ...base, note: a1Note }); });
      const a1Key = calls[0]!.key;

      // B1 与 A1 并发，随后回 A 显式放弃 A1
      rerender({ meetingId: "meeting-B" });
      let b1Promise!: Promise<unknown>;
      act(() => { b1Promise = result.current.resubmit({ ...base, note: "B1" }); });
      await act(async () => {
        b1.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
        await b1Promise;
      });
      rerender({ meetingId: "meeting-A" });
      expect(result.current.busy).toBe(true);
      act(() => { result.current.abandonPendingWrite(); });
      expect(result.current.pendingWrite).toBeNull();
      expect(result.current.busy).toBe(false);

      let a2Key = "";
      if (row.a2 !== "none") {
        let a2Promise!: Promise<unknown>;
        act(() => { a2Promise = result.current.resubmit({ ...base, note: a2Note }); });
        a2Key = calls[2]!.key;
        if (row.a2 === "success") {
          await act(async () => {
            a2.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
            await a2Promise;
          });
          expect(result.current.pendingWrite).toBeNull();
        } else {
          await act(async () => {
            a2.resolve({ ok: false, status: 503, error: "A2 未知", network: true });
            await a2Promise;
          });
          expect(result.current.pendingWrite?.identity).toContain(a2Note);
          expect(result.current.failure?.message).toContain("A2 未知");
        }
      }

      // 旧 A1 迟到；可选择在 B 视图或 A 视图收到
      if (row.resolveInB) rerender({ meetingId: "meeting-B" });
      await act(async () => {
        if (row.oldResult === "success") a1.resolve({ ok: true, link: mapMeetingWorkflowLinkToUi(linkDto) });
        else if (row.oldResult === "unknown") a1.resolve({ ok: false, status: 503, error: "A1 迟到未知", network: true });
        else a1.resolve({ ok: false, status: 400, error: "A1 明确失败" });
        await a1Promise;
      });

      if (row.resolveInB) {
        expect(result.current.pendingWrite).toBeNull();
        expect(result.current.failure).toBeNull();
        expect(result.current.busy).toBe(false);
      }
      rerender({ meetingId: "meeting-A" });

      // A1 迟到后只保留 A2 的未决结果；不得复活 A1 pending/failure
      if (row.a2 === "unknown") {
        expect(result.current.pendingWrite?.identity).toContain(a2Note);
        expect(result.current.failure?.message).toContain("A2 未知");
      } else {
        expect(result.current.pendingWrite).toBeNull();
        expect(result.current.failure).toBeNull();
      }

      // 同 identity 重试键语义
      const retryNote = row.a2 === "none" ? a1Note : a2Note;
      const beforeRetry = calls.length;
      await act(async () => {
        await result.current.resubmit({ ...base, note: retryNote });
      });
      expect(calls.length).toBe(beforeRetry + 1);
      if (row.a2 === "unknown") {
        expect(calls[beforeRetry]!.key).toBe(a2Key);
      } else {
        expect(calls[beforeRetry]!.key).not.toBe(row.a2 === "none" ? a1Key : a2Key);
      }
    },
  );

  it("读取失败时 reconcile 不得清除 pending（由面板保证；hook 仍可对账）", async () => {
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn(async () => ({
        ok: false as const,
        status: 500,
        error: "网络",
        network: true,
      })),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "m-1", userId: "user-1", transport }),
    );

    await act(async () => {
      await result.current.resubmit({
        resolutionId: "res-1",
        predecessorWorkflowId: "wf-1",
        note: "说明",
        expectedRevision: 1,
        sourceResolutionVersion: 2,
      });
    });
    expect(result.current.pendingWrite).not.toBeNull();
    // 面板仅在 load 成功后才调用 reconcile；hook 单测仍验证对账清除语义。
    act(() => {
      result.current.reconcilePendingWrite();
    });
    expect(result.current.pendingWrite).toBeNull();
  });
});

const unknownResult = (label: string): MeetingWorkflowWriteResult => ({
  ok: false,
  status: 503,
  error: label,
  network: true,
});
const successResult = (): MeetingWorkflowWriteResult => ({
  ok: true,
  link: mapMeetingWorkflowLinkToUi(linkDto),
});
const definitiveResult = (label: string): MeetingWorkflowWriteResult => ({
  ok: false,
  status: 400,
  error: label,
});

const resubmitBase = {
  resolutionId: "res-1",
  predecessorWorkflowId: "wf-1",
  expectedRevision: 1,
  sourceResolutionVersion: 2,
};

describe("useMeetingWorkflow · 异步回包统一所有权（同会议 / 切换会议）", () => {
  it("同会议首次未知 → 同键重试在途 → abandon → 旧 503 迟到：pending 不复活、键不复活", async () => {
    const first = deferred<MeetingWorkflowWriteResult>();
    const retry = deferred<MeetingWorkflowWriteResult>();
    const calls: { note: string; key: string }[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
        calls.push({ note: input.note ?? "", key });
        return calls.length === 1 ? first.promise : retry.promise;
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "meeting-A", userId: "user-1", transport }),
    );

    await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      first.resolve(unknownResult("A1 未知"));
      await p;
    });
    expect(result.current.pendingWrite?.identity).toContain("A1");
    const originalKey = calls[0]!.key;

    let retryPromise!: Promise<unknown>;
    act(() => {
      retryPromise = result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(calls.length).toBe(2);
    expect(calls[1]!.key).toBe(originalKey);
    expect(result.current.busy).toBe(true);

    act(() => {
      result.current.abandonPendingWrite();
    });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.busy).toBe(false);

    await act(async () => {
      retry.resolve(unknownResult("A1 迟到未知"));
      await retryPromise;
    });

    // 关键回归：迟到的同 generation 未知回包不得把 pending 又写回来
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();
    expect(result.current.busy).toBe(false);
    expect(result.current.staleSuccess).toBe(false);

    // abandon 已轮换幂等键：同正文重试不得复用旧键
    await act(async () => {
      retry.resolve(successResult());
    });
    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(calls.length).toBe(3);
    expect(calls[2]!.key).not.toBe(originalKey);
  });

  it("同会议首次未知 → 同键重试在途 → 成功 reconcile → 旧 503 迟到：pending 不复活，原键仍保留", async () => {
    const first = deferred<MeetingWorkflowWriteResult>();
    const retry = deferred<MeetingWorkflowWriteResult>();
    const calls: { note: string; key: string }[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
        calls.push({ note: input.note ?? "", key });
        return calls.length === 1 ? first.promise : retry.promise;
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "meeting-A", userId: "user-1", transport }),
    );

    await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      first.resolve(unknownResult("A1 未知"));
      await p;
    });
    const originalKey = calls[0]!.key;

    let retryPromise!: Promise<unknown>;
    act(() => {
      retryPromise = result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(result.current.busy).toBe(true);

    act(() => {
      result.current.reconcilePendingWrite();
    });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();

    const late = await act(async () => {
      retry.resolve(unknownResult("A1 迟到未知"));
      return retryPromise;
    });
    expect((late as { stale?: boolean }).stale).toBe(true);
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();
    expect(result.current.busy).toBe(false);

    // 对账保留原幂等键：同 identity 重试复用（不换键冒充新操作）
    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(calls.length).toBe(3);
    expect(calls[2]!.key).toBe(originalKey);
  });

  it("新操作在途时旧回包到达：不提前释放 busy，也不清新操作状态", async () => {
    const first = deferred<MeetingWorkflowWriteResult>();
    const oldRetry = deferred<MeetingWorkflowWriteResult>();
    const fresh = deferred<MeetingWorkflowWriteResult>();
    const calls: { note: string; key: string }[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
        calls.push({ note: input.note ?? "", key });
        if (calls.length === 1) return first.promise;
        if (calls.length === 2) return oldRetry.promise;
        return fresh.promise;
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "meeting-A", userId: "user-1", transport }),
    );

    await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      first.resolve(unknownResult("A1 未知"));
      await p;
    });

    let oldPromise!: Promise<unknown>;
    act(() => {
      oldPromise = result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    act(() => {
      result.current.abandonPendingWrite();
    });
    expect(result.current.busy).toBe(false);

    let freshPromise!: Promise<unknown>;
    act(() => {
      freshPromise = result.current.resubmit({ ...resubmitBase, note: "A3" });
    });
    expect(result.current.busy).toBe(true);
    const freshKey = calls[2]!.key;

    // 旧回包在 A3 在途时到达：不得解锁 A3 的 busy，也不得写入 pending/failure
    await act(async () => {
      oldRetry.resolve(unknownResult("A1 迟到未知"));
      await oldPromise;
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();

    await act(async () => {
      fresh.resolve(unknownResult("A3 未知"));
      await freshPromise;
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.pendingWrite?.identity).toContain("A3");
    expect(result.current.failure?.message).toContain("A3 未知");

    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "A3" });
    });
    expect(calls[3]!.key).toBe(freshKey);
  });

  it("仍有所有权的回包跨会议切回后仍写回原 scope（不因换 generation 失效）", async () => {
    const retry = deferred<MeetingWorkflowWriteResult>();
    const calls: { note: string; key: string }[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
        calls.push({ note: input.note ?? "", key });
        if (calls.length === 1) return Promise.resolve(unknownResult("A1 首次未知"));
        return retry.promise;
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    const originalKey = calls[0]!.key;

    let retryPromise!: Promise<unknown>;
    act(() => {
      retryPromise = result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(calls[1]!.key).toBe(originalKey);

    rerender({ meetingId: "meeting-B" });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.busy).toBe(false);
    rerender({ meetingId: "meeting-A" });
    expect(result.current.busy).toBe(true);

    const outcome = await act(async () => {
      retry.resolve(unknownResult("A1 重试未知"));
      return retryPromise;
    });
    // 所有权未失效：回包仍写回自己的 scope 存储（stale 仅表示回包跨代次，不表示丢弃）
    expect((outcome as { outcomeUnknown?: boolean }).outcomeUnknown).toBe(true);
    expect(result.current.pendingWrite?.identity).toContain("A1");
    expect(result.current.failure?.message).toContain("A1 重试未知");
    expect(result.current.busy).toBe(false);

    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(calls[2]!.key).toBe(originalKey);
  });

  it("在 B 放弃只作废 B 的操作，A 仍有效的在途所有权不受影响", async () => {
    const a1 = deferred<MeetingWorkflowWriteResult>();
    const b1 = deferred<MeetingWorkflowWriteResult>();
    const calls: { note: string; key: string }[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
        calls.push({ note: input.note ?? "", key });
        return input.note === "B1" ? b1.promise : a1.promise;
      }),
    };

    const { result, rerender } = renderHook(
      (props: { meetingId: string }) =>
        useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
      { initialProps: { meetingId: "meeting-A" } },
    );

    let a1Promise!: Promise<unknown>;
    act(() => {
      a1Promise = result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    const a1Key = calls[0]!.key;

    rerender({ meetingId: "meeting-B" });
    let b1Promise!: Promise<unknown>;
    act(() => {
      b1Promise = result.current.resubmit({ ...resubmitBase, note: "B1" });
    });
    expect(result.current.busy).toBe(true);
    act(() => {
      result.current.abandonPendingWrite();
    });
    expect(result.current.busy).toBe(false);

    await act(async () => {
      b1.resolve(unknownResult("B1 迟到未知"));
      await b1Promise;
    });
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();

    rerender({ meetingId: "meeting-A" });
    expect(result.current.busy).toBe(true);
    await act(async () => {
      a1.resolve(unknownResult("A1 未知"));
      await a1Promise;
    });
    expect(result.current.pendingWrite?.identity).toContain("A1");
    expect(result.current.failure?.message).toContain("A1 未知");
    expect(result.current.busy).toBe(false);

    await act(async () => {
      await result.current.resubmit({ ...resubmitBase, note: "A1" });
    });
    expect(calls.at(-1)!.key).toBe(a1Key);
  });

  it("仍有所有权时同键重试：未知→未知保留原键，成功→清除并轮换", async () => {
    const results = [
      deferred<MeetingWorkflowWriteResult>(),
      deferred<MeetingWorkflowWriteResult>(),
      deferred<MeetingWorkflowWriteResult>(),
      deferred<MeetingWorkflowWriteResult>(),
    ];
    const calls: { note: string; key: string }[] = [];
    const transport = {
      submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
      resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
        calls.push({ note: input.note ?? "", key });
        return results[calls.length - 1]!.promise;
      }),
    };

    const { result } = renderHook(() =>
      useMeetingWorkflow({ saveId: "save-1", meetingId: "meeting-A", userId: "user-1", transport }),
    );

    await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      results[0]!.resolve(unknownResult("第一次未知"));
      await p;
    });
    const key1 = calls[0]!.key;
    expect(result.current.pendingWrite?.identity).toContain("A1");

    const second = await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      results[1]!.resolve(unknownResult("第二次仍未知"));
      return p;
    });
    expect(calls[1]!.key).toBe(key1);
    expect((second as { outcomeUnknown?: boolean }).outcomeUnknown).toBe(true);
    expect((second as { stale?: boolean }).stale).toBeUndefined();
    expect(result.current.pendingWrite?.identity).toContain("A1");
    expect(result.current.failure?.message).toContain("第二次仍未知");

    const third = await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      results[2]!.resolve(successResult());
      return p;
    });
    expect(calls[2]!.key).toBe(key1);
    expect((third as { ok: boolean }).ok).toBe(true);
    expect(result.current.pendingWrite).toBeNull();
    expect(result.current.failure).toBeNull();
    expect(result.current.staleSuccess).toBe(false);
    expect(result.current.busy).toBe(false);

    await act(async () => {
      const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
      results[3]!.resolve(successResult());
      await p;
    });
    expect(calls[3]!.key).not.toBe(key1);
  });

  type Invalidation = "abandon" | "reconcile";
  type NewOp = "none" | "success" | "unknown";
  type NewIdentity = "same" | "different";
  type LateResult = "success" | "unknown" | "definitive_failure";

  const ownershipRows = (["abandon", "reconcile"] as const).flatMap((invalidation) =>
    (["none", "success", "unknown"] as const).flatMap((newOp) =>
      (newOp === "none" ? (["same"] as const) : (["same", "different"] as const)).flatMap((newIdentity) =>
        (["success", "unknown", "definitive_failure"] as const).flatMap((lateResult) =>
          ([false, true] as const).map((resolveInB) => ({ invalidation, newOp, newIdentity, lateResult, resolveInB })),
        ),
      ),
    ),
  );

  it.each(ownershipRows)(
    "$invalidation 后旧回包（$lateResult）不复活/不清除：newOp=$newOp identity=$newIdentity inB=$resolveInB",
    async (row) => {
      const first = deferred<MeetingWorkflowWriteResult>();
      const oldInFlight = deferred<MeetingWorkflowWriteResult>();
      const newInFlight = deferred<MeetingWorkflowWriteResult>();
      const calls: { note: string; key: string }[] = [];
      const transport = {
        submit: vi.fn(async () => ({ ok: false as const, status: 500, error: "n/a" })),
        resubmit: vi.fn((input: { note?: string }, key: string): Promise<MeetingWorkflowWriteResult> => {
          calls.push({ note: input.note ?? "", key });
          if (calls.length === 1) return first.promise;
          if (calls.length === 2) return oldInFlight.promise;
          if (calls.length === 3 && row.newOp !== "none") return newInFlight.promise;
          return Promise.resolve(successResult());
        }),
      };

      const { result, rerender } = renderHook(
        (props: { meetingId: string }) =>
          useMeetingWorkflow({ saveId: "save-1", meetingId: props.meetingId, userId: "user-1", transport }),
        { initialProps: { meetingId: "meeting-A" } },
      );

      // 同会议：首次 503 建立 pending
      await act(async () => {
        const p = result.current.resubmit({ ...resubmitBase, note: "A1" });
        first.resolve(unknownResult("A1 未知"));
        await p;
      });
      expect(result.current.pendingWrite?.identity).toContain("A1");
      const originalKey = calls[0]!.key;

      // 同 identity 重试在途
      let oldPromise!: Promise<unknown>;
      act(() => {
        oldPromise = result.current.resubmit({ ...resubmitBase, note: "A1" });
      });
      expect(calls[1]!.key).toBe(originalKey);

      // 在途期间 abandon / 成功 reconcile
      act(() => {
        if (row.invalidation === "abandon") result.current.abandonPendingWrite();
        else result.current.reconcilePendingWrite();
      });
      expect(result.current.pendingWrite).toBeNull();
      expect(result.current.failure).toBeNull();

      const newNote = row.newIdentity === "same" ? "A1" : "A2";
      let newKey = "";
      if (row.newOp !== "none") {
        let newPromise!: Promise<unknown>;
        act(() => {
          newPromise = result.current.resubmit({ ...resubmitBase, note: newNote });
        });
        expect(calls.length).toBe(3);
        newKey = calls[2]!.key;
        if (row.newOp === "success") {
          await act(async () => {
            newInFlight.resolve(successResult());
            await newPromise;
          });
          expect(result.current.pendingWrite).toBeNull();
        } else {
          await act(async () => {
            newInFlight.resolve(unknownResult(`${newNote} 未知`));
            await newPromise;
          });
          expect(result.current.pendingWrite?.identity).toContain(newNote);
          expect(result.current.failure?.message).toContain(`${newNote} 未知`);
        }
      }

      // 旧回包迟到：可在 A 视图或已切到 B 视图时到达
      if (row.resolveInB) rerender({ meetingId: "meeting-B" });
      await act(async () => {
        oldInFlight.resolve(
          row.lateResult === "success"
            ? successResult()
            : row.lateResult === "unknown"
              ? unknownResult("A1 迟到未知")
              : definitiveResult("A1 明确失败"),
        );
        await oldPromise;
      });
      if (row.resolveInB) {
        expect(result.current.pendingWrite).toBeNull();
        expect(result.current.failure).toBeNull();
        expect(result.current.busy).toBe(false);
        rerender({ meetingId: "meeting-A" });
      }

      // 旧回包只属于已失效的操作：不复活、不清除、不覆盖后续状态
      if (row.newOp === "unknown") {
        expect(result.current.pendingWrite?.identity).toContain(newNote);
        expect(result.current.failure?.message).toContain(`${newNote} 未知`);
        expect(result.current.failure?.message).not.toContain("A1 迟到未知");
      } else {
        expect(result.current.pendingWrite).toBeNull();
        expect(result.current.failure).toBeNull();
      }
      expect(result.current.staleSuccess).toBe(false);
      expect(result.current.busy).toBe(false);

      // 幂等键语义：新未决仍复用其键；成功后轮换；abandon 后换新键、reconcile 后保留原键
      const beforeRetry = calls.length;
      const retryNote = row.newOp === "unknown" ? newNote : "A1";
      await act(async () => {
        await result.current.resubmit({ ...resubmitBase, note: retryNote });
      });
      expect(calls.length).toBe(beforeRetry + 1);
      const retryKey = calls[beforeRetry]!.key;
      if (row.newOp === "unknown") {
        expect(retryKey).toBe(newKey);
      } else if (row.newOp === "success") {
        expect(retryKey).not.toBe(newKey);
      } else if (row.invalidation === "abandon") {
        expect(retryKey).not.toBe(originalKey);
      } else {
        expect(retryKey).toBe(originalKey);
      }
    },
  );
});
