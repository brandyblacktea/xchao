// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MeetingPanel } from "@/app/court/[saveId]/characters/meeting-panel";
import {
  OralDecreePanel,
  type OralDecreeRoster,
  type OralDecreeRosterItem,
} from "@/app/court/[saveId]/characters/oral-decree-panel";
import type {
  MeetingData,
  MeetingMessageData,
  MeetingParticipantData,
  MeetingRoundData,
} from "@/app/court/[saveId]/characters/meeting-types";
import type { WorkflowDraft, WorkflowPayloadPreview } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";
const MEETING_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const TEST_ROSTER: OralDecreeRosterItem[] = [
  { name: "张居正", post: "内阁首辅" },
  { name: "王崇古", post: "兵部尚书" },
  { name: "海瑞", post: "左佥都御史" },
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeMeetingData(overrides: Partial<MeetingData> = {}): MeetingData {
  return {
    meeting: {
      id: MEETING_ID,
      saveId: SAVE_ID,
      kind: "meeting",
      title: "文华殿议政",
      agenda: "商讨太仓银两与海防军饷",
      orgRevision: 1,
      status: "active",
      version: 1,
      createdAt: "2026-11-06T00:00:00.000Z",
      updatedAt: "2026-11-06T00:00:00.000Z",
    },
    participants: [
      {
        id: "p1",
        characterId: "c_gu",
        characterName: "顾惜珠",
        posts: [{ post: "户部主事", org: "户部" }],
        orgRevision: 1,
        status: "joined",
        joinedAt: "2026-11-06T00:00:00.000Z",
        leftAt: null,
        currentPosts: [{ post: "户部主事", org: "户部" }],
        departed: false,
      },
      {
        id: "p2",
        characterId: "c_qin",
        characterName: "秦惊鸿",
        posts: [{ post: "兵部郎中", org: "兵部" }],
        orgRevision: 1,
        status: "joined",
        joinedAt: "2026-11-06T00:00:00.000Z",
        leftAt: null,
        currentPosts: [{ post: "兵部郎中", org: "兵部" }],
        departed: false,
      },
    ],
    rounds: [],
    messages: [],
    summary: null,
    resolutions: [],
    currentRound: null,
    model: {
      npcChat: true,
      meetingSummary: true,
      settingsPath: "/settings/llm",
    },
    ...overrides,
  };
}

function makeDraft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    id: "draft-open-1",
    title: "测试开放旨意",
    oracleText: "开放旨意原文",
    status: "awaiting_review",
    revision: 1,
    sourceMessageId: null,
    updatedAt: "2026-11-06T00:00:00.000Z",
    proposalKind: "edict_open",
    unverified: false,
    rejectReason: null,
    executed: false,
    executedVersion: null,
    needsActor: false,
    ...overrides,
  };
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

describe("会议皇上发言与更换主办人界面交互", () => {
  it("输入框在会议进行中可用/其他状态禁用", async () => {
    // 1. 进行中 (active)
    const activeData = makeMeetingData();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes(`/api/saves/${SAVE_ID}/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: activeData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, rerender, queryByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-input")).toBeDefined();
    });

    const input = getByTestId("player-speech-input") as HTMLTextAreaElement;
    const sendBtn = getByTestId("player-speech-send") as HTMLButtonElement;

    expect(input.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(true); // 空内容禁用
    expect(queryByTestId("player-speech-inactive-notice")).toBeNull();

    fireEvent.change(input, { target: { value: "朕意已决。" } });
    expect(sendBtn.disabled).toBe(false);

    // 2. 暂停中 (paused)
    const pausedData = makeMeetingData({
      meeting: { ...activeData.meeting, status: "paused" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes(`/api/saves/${SAVE_ID}/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: pausedData });
        }
        return jsonResponse(200, { ok: true, code: 0, data: [] });
      }),
    );

    cleanup();
    const pausedView = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );
    await waitFor(() => {
      expect(pausedView.getByTestId("player-speech-input")).toBeDefined();
    });

    const pausedInput = pausedView.getByTestId("player-speech-input") as HTMLTextAreaElement;
    const pausedSendBtn = pausedView.getByTestId("player-speech-send") as HTMLButtonElement;
    expect(pausedInput.disabled).toBe(true);
    expect(pausedSendBtn.disabled).toBe(true);
    expect(pausedView.getByTestId("player-speech-inactive-notice")).toBeDefined();
  });

  it("发送立即显示“皇上”气泡", async () => {
    const meetingData = makeMeetingData();
    let resolvePost!: (res: Response) => void;
    const postPromise = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        if (url.endsWith(`/messages`) && init?.method === "POST") {
          return postPromise;
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, queryByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-input")).toBeDefined();
    });

    const input = getByTestId("player-speech-input") as HTMLTextAreaElement;
    const sendBtn = getByTestId("player-speech-send") as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "准奏。（拂袖）〔户部且看实效〕" } });
    fireEvent.click(sendBtn);

    // 发送中立刻展示乐观气泡
    const optimisticBubble = getByTestId("player-speech-bubble-optimistic");
    expect(optimisticBubble).toBeDefined();
    expect(optimisticBubble.textContent).toContain("皇上");
    expect(optimisticBubble.textContent).toContain("准奏。");
    expect(optimisticBubble.textContent).toContain("户部且看实效");

    // 服务端返回成功
    const serverMessage: MeetingMessageData = {
      id: "msg-p1",
      role: "player",
      characterId: null,
      characterName: "皇上",
      body: "准奏。（拂袖）〔户部且看实效〕",
      seq: 1,
      roundNo: 1,
      status: "done",
      error: null,
      createdAt: "2026-11-06T00:01:00.000Z",
    };
    const updatedMeetingData: MeetingData = {
      ...meetingData,
      messages: [serverMessage],
      meeting: { ...meetingData.meeting, version: 2 },
    };

    await act(async () => {
      resolvePost(
        jsonResponse(200, {
          ok: true,
          code: 0,
          data: {
            ...updatedMeetingData,
            message: serverMessage,
          },
        }),
      );
    });

    await waitFor(() => {
      expect(queryByTestId("player-speech-bubble-optimistic")).toBeNull();
      const realMessage = getByTestId(`meeting-player-message-${serverMessage.id}`);
      expect(realMessage).toBeDefined();
      expect(realMessage.textContent).toContain("皇上");
      expect(realMessage.textContent).toContain("准奏。");
    });
  });

  it("点名多选在有未结束轮次时置灰且提示", async () => {
    // 轮次处于 running 态
    const runningRound: MeetingRoundData = {
      id: "r1",
      roundNo: 1,
      status: "running",
      queue: ["c_gu"],
      cursor: 0,
      maxCalls: 1,
      remaining: 1,
      createdAt: "2026-11-06T00:00:00.000Z",
      updatedAt: "2026-11-06T00:00:00.000Z",
    };
    const meetingData = makeMeetingData({
      rounds: [runningRound],
      currentRound: runningRound,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes(`/api/saves/${SAVE_ID}/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        return jsonResponse(200, { ok: true, code: 0, data: [] });
      }),
    );

    const { getByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-respondent-c_gu")).toBeDefined();
    });

    const checkboxGu = getByTestId("player-speech-respondent-c_gu") as HTMLInputElement;
    const checkboxQin = getByTestId("player-speech-respondent-c_qin") as HTMLInputElement;
    const warning = getByTestId("player-speech-respondent-warning");

    expect(checkboxGu.disabled).toBe(true);
    expect(checkboxQin.disabled).toBe(true);
    expect(warning.textContent).toContain("已有一轮未结束，不能点名；可只发言，之后发言的大臣都能看到");
  });

  it("点名成功后触发依次发言", async () => {
    const meetingData = makeMeetingData();
    const fetchCalls: Array<{ url: string; method?: string; body?: unknown }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        fetchCalls.push({ url, method, body });

        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        if (url.endsWith(`/messages`) && method === "POST") {
          const newRound: MeetingRoundData = {
            id: "r1",
            roundNo: 1,
            status: "running",
            queue: ["c_gu", "c_qin"],
            cursor: 0,
            maxCalls: 2,
            remaining: 2,
            createdAt: "2026-11-06T00:00:00.000Z",
            updatedAt: "2026-11-06T00:00:00.000Z",
          };
          const playerMsg: MeetingMessageData = {
            id: "msg-p1",
            role: "player",
            characterId: null,
            characterName: "皇上",
            body: "二位卿家各抒己见。",
            seq: 1,
            roundNo: 1,
            status: "done",
            error: null,
            createdAt: "2026-11-06T00:01:00.000Z",
          };
          const updated: MeetingData = {
            ...meetingData,
            rounds: [newRound],
            currentRound: newRound,
            messages: [playerMsg],
            meeting: { ...meetingData.meeting, version: 2 },
          };
          return jsonResponse(200, {
            ok: true,
            code: 0,
            data: {
              ...updated,
              message: playerMsg,
              startedRound: {
                roundNo: 1,
                maxCalls: 2,
                queue: ["c_gu", "c_qin"],
                status: "running",
              },
            },
          });
        }
        if (url.endsWith("/rounds/1/next") && method === "POST") {
          const nextCount = fetchCalls.filter((c) => c.url.endsWith("/rounds/1/next")).length;
          const remaining = 2 - nextCount;
          const characterId = nextCount === 1 ? "c_gu" : "c_qin";
          const characterName = nextCount === 1 ? "顾惜珠" : "秦惊鸿";
          return jsonResponse(200, {
            ok: true,
            code: 0,
            data: {
              ...meetingData,
              currentRound: {
                id: "r1",
                roundNo: 1,
                status: remaining === 0 ? "done" : "running",
                queue: ["c_gu", "c_qin"],
                cursor: nextCount,
                maxCalls: 2,
                remaining,
                createdAt: "2026-11-06T00:00:00.000Z",
                updatedAt: "2026-11-06T00:00:00.000Z",
              },
              speech: {
                messageId: `msg-${characterId}`,
                characterId,
                characterName,
                roundNo: 1,
                seq: nextCount + 1,
                status: "done",
                body: `${characterName}遵旨。`,
                error: null,
                notice: null,
                discarded: false,
                settingsPath: "/settings/llm",
              },
            },
          });
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-respondent-c_gu")).toBeDefined();
    });

    fireEvent.click(getByTestId("player-speech-respondent-c_gu"));
    fireEvent.click(getByTestId("player-speech-respondent-c_qin"));

    const input = getByTestId("player-speech-input");
    fireEvent.change(input, { target: { value: "二位卿家各抒己见。" } });

    fireEvent.click(getByTestId("player-speech-send"));

    await waitFor(() => {
      const nextCalls = fetchCalls.filter((c) => c.url.endsWith("/rounds/1/next"));
      expect(nextCalls.length).toBe(2);
    });

    const msgCall = fetchCalls.find((c) => c.url.endsWith("/messages") && c.method === "POST");
    expect(msgCall).toBeDefined();
    expect((msgCall?.body as any)?.respondentIds).toEqual(["c_gu", "c_qin"]);
  });

  it("不点名只发一次 POST 且不调用 /rounds", async () => {
    const meetingData = makeMeetingData();
    const fetchCalls: Array<{ url: string; method?: string; body?: unknown }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        fetchCalls.push({ url, method, body });

        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        if (url.endsWith(`/messages`) && method === "POST") {
          const playerMsg: MeetingMessageData = {
            id: "msg-p1",
            role: "player",
            characterId: null,
            characterName: "皇上",
            body: "朕意已决。",
            seq: 1,
            roundNo: 1,
            status: "done",
            error: null,
            createdAt: "2026-11-06T00:01:00.000Z",
          };
          return jsonResponse(200, {
            ok: true,
            code: 0,
            data: {
              ...meetingData,
              messages: [playerMsg],
              message: playerMsg,
            },
          });
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-input")).toBeDefined();
    });

    const input = getByTestId("player-speech-input");
    fireEvent.change(input, { target: { value: "朕意已决。" } });
    fireEvent.click(getByTestId("player-speech-send"));

    await waitFor(() => {
      const msgCalls = fetchCalls.filter((c) => c.url.endsWith("/messages") && c.method === "POST");
      expect(msgCalls.length).toBe(1);
    });

    const roundsCalls = fetchCalls.filter((c) => c.url.includes("/rounds"));
    expect(roundsCalls.length).toBe(0);

    const msgCall = fetchCalls.find((c) => c.url.endsWith("/messages") && c.method === "POST");
    expect((msgCall?.body as any)?.respondentIds).toBeUndefined();
  });

  it("409 点名被拒保留输入与所选人且不显示为已发送", async () => {
    const meetingData = makeMeetingData();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        if (url.endsWith(`/messages`) && method === "POST") {
          return jsonResponse(409, {
            ok: false,
            code: 3,
            error: "已有一轮尚未结束；请先继续/暂停/结束它，再开新一轮",
          });
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, queryByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-respondent-c_gu")).toBeDefined();
    });

    fireEvent.click(getByTestId("player-speech-respondent-c_gu"));

    const input = getByTestId("player-speech-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "户部速办。" } });

    fireEvent.click(getByTestId("player-speech-send"));

    await waitFor(() => {
      expect(getByTestId("player-speech-error")).toBeDefined();
    });

    expect(getByTestId("player-speech-error").textContent).toContain("已有一轮尚未结束");
    // 输入与选择未被清除
    expect(input.value).toBe("户部速办。");
    const checkboxGu = getByTestId("player-speech-respondent-c_gu") as HTMLInputElement;
    expect(checkboxGu.checked).toBe(true);
    // 气泡被撤除，未显示为已发送
    expect(queryByTestId("player-speech-bubble-optimistic")).toBeNull();
  });

  it("同键重发复用同一幂等键", async () => {
    const meetingData = makeMeetingData();
    const capturedKeys: string[] = [];
    let shouldFail = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        if (url.endsWith(`/messages`) && method === "POST") {
          const key = (init?.headers as Record<string, string>)?.["idempotency-key"];
          if (key) capturedKeys.push(key);
          if (shouldFail) {
            return jsonResponse(500, { ok: false, code: 1, error: "系统故障，重发尝试" });
          }
          return jsonResponse(200, {
            ok: true,
            code: 0,
            data: {
              ...meetingData,
              messages: [
                {
                  id: "msg-p1",
                  role: "player",
                  characterId: null,
                  characterName: "皇上",
                  body: "兵部即日点验。",
                  seq: 1,
                  roundNo: 1,
                  status: "done",
                  error: null,
                  createdAt: "2026-11-06T00:01:00.000Z",
                },
              ],
            },
          });
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-input")).toBeDefined();
    });

    const input = getByTestId("player-speech-input");
    fireEvent.change(input, { target: { value: "兵部即日点验。" } });

    // 第一次发送失败
    fireEvent.click(getByTestId("player-speech-send"));

    await waitFor(() => {
      expect(getByTestId("player-speech-retry")).toBeDefined();
    });

    expect(capturedKeys.length).toBe(1);
    const firstKey = capturedKeys[0];

    // 第二次点击重发
    shouldFail = false;
    fireEvent.click(getByTestId("player-speech-retry"));

    await waitFor(() => {
      expect(capturedKeys.length).toBe(2);
    });

    expect(capturedKeys[1]).toBe(firstKey);
  });

  it("防连点：在途时禁用发送", async () => {
    const meetingData = makeMeetingData();
    let postCallCount = 0;
    const pendingPromise = new Promise<Response>(() => {});

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        if (url.includes("/workflow/drafts")) {
          return jsonResponse(200, { ok: true, code: 0, data: [] });
        }
        if (url.endsWith(`/messages`) && method === "POST") {
          postCallCount += 1;
          return pendingPromise;
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("player-speech-input")).toBeDefined();
    });

    const input = getByTestId("player-speech-input");
    const sendBtn = getByTestId("player-speech-send") as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "防连点测试。" } });
    fireEvent.click(sendBtn);

    expect(postCallCount).toBe(1);
    expect(sendBtn.disabled).toBe(true);

    // 再次点击不增加 fetch
    fireEvent.click(sendBtn);
    expect(postCallCount).toBe(1);
  });

  it("皇上发言无重试按钮", async () => {
    const round: MeetingRoundData = {
      id: "r1",
      roundNo: 1,
      status: "done",
      queue: ["c_gu"],
      cursor: 1,
      maxCalls: 1,
      remaining: 0,
      createdAt: "2026-11-06T00:00:00.000Z",
      updatedAt: "2026-11-06T00:00:00.000Z",
    };
    const messages: MeetingMessageData[] = [
      {
        id: "msg-fail",
        role: "character",
        characterId: "c_gu",
        characterName: "顾惜珠",
        body: "",
        seq: 1,
        roundNo: 1,
        status: "failed",
        error: "模型不可用",
        createdAt: "2026-11-06T00:01:00.000Z",
      },
      {
        id: "msg-player",
        role: "player",
        characterId: null,
        characterName: "皇上",
        body: "继续议事。",
        seq: 2,
        roundNo: 1,
        status: "done",
        error: null,
        createdAt: "2026-11-06T00:02:00.000Z",
      },
    ];
    const meetingData = makeMeetingData({
      rounds: [round],
      messages,
      currentRound: null,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        return jsonResponse(200, { ok: true, code: 0, data: [] });
      }),
    );

    const { getByTestId, queryByTestId, getAllByRole } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByTestId("meeting-player-message-msg-player")).toBeDefined();
    });

    const playerBubble = getByTestId("meeting-player-message-msg-player");
    expect(playerBubble.textContent).toContain("皇上");
    expect(playerBubble.textContent).toContain("继续议事。");

    // 大臣失败发言有重试按钮
    const retryButtons = getAllByRole("button", { name: "只重试这条发言" });
    expect(retryButtons.length).toBe(1);

    // 皇上气泡内绝无重试按钮
    expect(within(playerBubble).queryByRole("button")).toBeNull();
  });

  it("纪要/决议来源里的发言人显示“皇上”", async () => {
    const playerMsg: MeetingMessageData = {
      id: "msg-player-1",
      role: "player",
      characterId: null,
      characterName: "皇上",
      body: "太仓老底不可动。",
      seq: 1,
      roundNo: 1,
      status: "done",
      error: null,
      createdAt: "2026-11-06T00:01:00.000Z",
    };

    const meetingData = makeMeetingData({
      messages: [playerMsg],
      summary: {
        id: "sum-1",
        sourceMessageIds: ["msg-player-1"],
        sourceSeq: 1,
        opinions: [{ text: "太仓不可动", sourceMessageIds: ["msg-player-1"] }],
        disagreements: [],
        todos: [{ text: "查验实存", sourceMessageIds: ["msg-player-1"] }],
        candidates: [
          {
            id: "cand-1",
            title: "稳守太仓案",
            body: "严禁擅支太仓粮饷。",
            sourceMessageIds: ["msg-player-1"],
          },
        ],
        model: "summary-v1",
        createdAt: "2026-11-06T00:05:00.000Z",
        stale: false,
      },
      resolutions: [
        {
          id: "res-1",
          meetingId: MEETING_ID,
          summaryId: "sum-1",
          candidateId: "cand-1",
          title: "稳守太仓决议",
          body: "严禁擅支太仓粮饷。",
          sourceMessageIds: ["msg-player-1"],
          version: 1,
          status: "pending",
          createdAt: "2026-11-06T00:06:00.000Z",
          notice: "待办理，尚未执行",
        },
      ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/meetings/${MEETING_ID}`)) {
          return jsonResponse(200, { ok: true, code: 0, data: meetingData });
        }
        return jsonResponse(200, { ok: true, code: 0, data: [] });
      }),
    );

    const { getByText, getAllByText } = render(
      createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }),
    );

    await waitFor(() => {
      expect(getByText("稳守太仓决议")).toBeDefined();
    });

    // 纪要意见展示发言人“皇上”，来源展示“皇上（msg-player-1）”
    expect(getAllByText("皇上：").length).toBeGreaterThanOrEqual(1);
    expect(getAllByText(/来源.*皇上（msg-player-1）/).length).toBeGreaterThanOrEqual(1);

    // 决议来源展示“皇上”
    expect(getAllByText(/来源发言：皇上（msg-player-1）/).length).toBeGreaterThanOrEqual(1);
  });

  it("“更换主办人”显隐与调用 openActor", async () => {
    const draft = makeDraft({
      id: "draft-open-change",
      proposalKind: "edict_open",
      needsActor: false,
      status: "awaiting_review",
      revision: 2,
    });

    let patchCalled = false;
    let patchBody: any = null;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes(`/workflow/${draft.id}/draft`) && method === "PATCH") {
          patchCalled = true;
          patchBody = JSON.parse(String(init?.body));
          return jsonResponse(200, { ok: true, code: 0, data: {} });
        }
        if (url.includes(`/workflow/${draft.id}/payload`) && method === "POST") {
          return jsonResponse(400, {
            ok: false,
            code: 2,
            error: "开放旨意校验未通过",
            data: {
              errorCode: "PAYLOAD_INVALID",
              reason: "主办须为在朝大臣（收到：None）",
            },
          });
        }
        return jsonResponse(200, { ok: true, code: 0, data: {} });
      }),
    );

    const onReload = vi.fn();
    const { getByTestId, queryByTestId } = render(
      createElement(OralDecreePanel, {
        open: true,
        saveId: SAVE_ID,
        conversationId: "conv-1",
        drafts: [draft],
        loading: false,
        busy: null,
        failure: null,
        loadError: null,
        onReload,
        onClose: () => {},
        onUpdate: async () => true,
        onWithdraw: async () => true,
        onReject: async () => true,
        roster: TEST_ROSTER,
      }),
    );

    // 1. “更换主办人”按钮正常露出
    const changeBtn = getByTestId(`oral-change-actor-${draft.id}`);
    expect(changeBtn).toBeDefined();

    // 2. 点击“预览拟执行”触发引擎拒绝：按钮高亮并显示原因
    const previewBtn = getByTestId(`oral-preview-${draft.id}`);
    fireEvent.click(previewBtn);

    await waitFor(() => {
      expect(getByTestId(`oral-change-actor-hint-${draft.id}`)).toBeDefined();
    });
    expect(getByTestId(`oral-change-actor-hint-${draft.id}`).textContent).toBe(
      "主办人已被引擎拒绝，请重新选择",
    );

    // 3. 点击“更换主办人”展开在朝大臣下拉
    fireEvent.click(changeBtn);

    expect(getByTestId(`oral-actor-select-box-${draft.id}`)).toBeDefined();
    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    const submit = getByTestId(`oral-actor-submit-${draft.id}`) as HTMLButtonElement;

    fireEvent.change(select, { target: { value: "王崇古" } });
    fireEvent.click(submit);

    await waitFor(() => {
      expect(patchCalled).toBe(true);
    });

    expect(patchBody).toEqual({
      expectedRevision: 2,
      openActor: "王崇古",
    });
    expect(onReload).toHaveBeenCalled();
  });

  it("needsActor 为 true 时不显示“更换主办人”", () => {
    const draft = makeDraft({
      id: "draft-open-needs-actor",
      proposalKind: "edict_open",
      needsActor: true,
      status: "awaiting_review",
    });

    const { getByTestId, queryByTestId } = render(
      createElement(OralDecreePanel, {
        open: true,
        saveId: SAVE_ID,
        conversationId: "conv-1",
        drafts: [draft],
        loading: false,
        busy: null,
        failure: null,
        loadError: null,
        onReload: () => {},
        onClose: () => {},
        onUpdate: async () => true,
        onWithdraw: async () => true,
        onReject: async () => true,
        roster: TEST_ROSTER,
      }),
    );

    // needsActor 为 true 时直接展示下拉框
    expect(getByTestId(`oral-actor-select-box-${draft.id}`)).toBeDefined();
    // 且不重复显示“更换主办人”按钮
    expect(queryByTestId(`oral-change-actor-${draft.id}`)).toBeNull();
  });
});
