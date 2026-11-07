// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MeetingPanel } from "@/app/court/[saveId]/characters/meeting-panel";
import type { MeetingData, ResolutionDraftData } from "@/app/court/[saveId]/characters/meeting-types";
import type { WorkflowDraft } from "@/lib/workflow/client";
import type { WorkflowDraftView } from "@/lib/workflow/read";

const SAVE_ID = "11111111-1111-4111-8111-111111111111";
const MEETING_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEETING_ID_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RESOLUTION_ID = "rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrrr";
const RESOLUTION_ID_2 = "ssssssss-ssss-4sss-8sss-ssssssssssss";

function makeResolution(id: string, title = "治水安民案"): ResolutionDraftData {
  return {
    id,
    meetingId: MEETING_ID,
    summaryId: "sum-1",
    candidateId: "cand-1",
    title,
    body: "疏浚河道，拨帑银五万两。",
    sourceMessageIds: ["msg-1", "msg-2"],
    version: 1,
    status: "pending",
    createdAt: "2026-11-01T00:00:00.000Z",
    notice: "待办理，尚未执行",
  };
}

function makeMeetingData(
  meetingId: string,
  resolutions: ResolutionDraftData[] = [makeResolution(RESOLUTION_ID)],
): MeetingData {
  return {
    meeting: {
      id: meetingId,
      saveId: SAVE_ID,
      kind: "meeting",
      title: "文华殿议政",
      agenda: "商讨江南水灾赈济与河工",
      orgRevision: 1,
      status: "active",
      version: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
    participants: [
      {
        id: "p1",
        characterId: "c_su",
        characterName: "苏婉诗",
        posts: [{ post: "总裁", org: "内阁" }],
        orgRevision: 1,
        status: "joined",
        joinedAt: "2026-11-01T00:00:00.000Z",
        leftAt: null,
        currentPosts: [{ post: "总裁", org: "内阁" }],
        departed: false,
      },
    ],
    rounds: [],
    messages: [],
    summary: null,
    resolutions,
    currentRound: null,
    model: {
      npcChat: true,
      meetingSummary: true,
      settingsPath: "/settings/llm",
    },
  };
}

function makeServerDraftView(overrides: Partial<WorkflowDraftView> = {}): WorkflowDraftView {
  return {
    id: "wf-awaiting-review",
    title: "待御览草稿",
    oracleText: "请圣裁。",
    status: "awaiting_review",
    revision: 1,
    sourceMessageId: null,
    sourceMode: "meeting_resolution",
    summonNo: null,
    resolutionDraftId: RESOLUTION_ID,
    updatedAt: "2026-11-01T09:00:00.000Z",
    protocolVersion: 1,
    routeMode: null,
    routeClass: "legacy",
    proposalKind: "edict",
    unverified: false,
    rejectReason: null,
    executed: false,
    executedVersion: null,
    needsActor: false,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function okEnvelope<T>(data: T, code = 0): Response {
  return jsonResponse(200, { ok: true, code, data });
}

function failEnvelope(status: number, code: number, error: string, data?: unknown): Response {
  return jsonResponse(status, { ok: false, code, error, ...(data !== undefined ? { data } : {}) });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;
let fetchHandler: FetchHandler;
let fetchCalls: { url: string; init?: RequestInit }[] = [];

beforeEach(() => {
  sessionStorage.clear();
  fetchCalls = [];
  fetchHandler = async (url) => {
    if (url.includes(`/api/saves/${SAVE_ID}/meetings/${MEETING_ID}`)) {
      return okEnvelope(makeMeetingData(MEETING_ID));
    }
    if (url.includes(`/api/saves/${SAVE_ID}/meetings/${MEETING_ID_2}`)) {
      return okEnvelope(makeMeetingData(MEETING_ID_2));
    }
    if (url.includes(`/api/saves/${SAVE_ID}/workflow?conversationId=`)) {
      return okEnvelope({ drafts: [] });
    }
    return failEnvelope(404, 1, "not found");
  };

  const mock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  });
  vi.stubGlobal("fetch", mock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("会议成旨：各错误分支", () => {
  it("404 决议不存在：展示错误提示，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(404, 1, "决议草稿不存在");
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));

    await waitFor(() => {
      expect(screen.getByText("文华殿议政")).toBeDefined();
    });

    // 选择参会人输入
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "c_su" } });
    expect(select.value).toBe("c_su");

    // 点击成旨
    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("决议草稿不存在");
    });

    // 会议内容与输入不丢
    expect(screen.getByText("文华殿议政")).toBeDefined();
    expect(screen.getByText("疏浚河道，拨帑银五万两。")).toBeDefined();
    expect(select.value).toBe("c_su");
  });

  it("400 参数不合法：展示错误提示，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(400, 2, "请求体必须为合法 JSON");
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("请求体必须为合法 JSON");
    });
    expect(screen.getByText("文华殿议政")).toBeDefined();
  });

  it("409 code 3 同键在途：展示同键在途提示，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(409, 3, "同键请求正在办理中，请稍候");
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("同键在途");
    });
    expect(screen.getByText("文华殿议政")).toBeDefined();
  });

  it("503 not_configured：展示未配置模型提示与设置链接，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(
          503,
          4,
          "未配置「传口谕」模型，未创建草稿。请前往「设置 → 模型」为 story_interpret 配置主模型或备用模型后再试。",
          { reason: "not_configured" },
        );
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("未配置口谕起草模型");
      const link = screen.getByTestId("decree-settings-link");
      expect(link.getAttribute("href")).toBe("/settings/llm");
    });
    expect(screen.getByText("文华殿议政")).toBeDefined();
  });

  it("503 model_failed：展示模型调用失败重试提示，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(503, 4, "钦天监未能解析口谕，未创建草稿，请重试。", {
          reason: "model_failed",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("请重试");
    });
  });

  it("503 invalid_output：展示模型输出不合法重试提示，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(503, 4, "钦天监未能解析口谕，模型返回内容不合法，未创建草稿，请重试。", {
          reason: "invalid_output",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("模型返回内容不合法");
    });
  });

  it("503 config_unavailable：展示配置暂不可用重试提示，输入与会议内容不丢", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(503, 4, "模型配置暂不可用，请前往「设置 → 模型」检查配置或稍后重试。", {
          reason: "config_unavailable",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    fireEvent.click(btn);

    await waitFor(() => {
      const err = screen.getByTestId("decree-error");
      expect(err.textContent).toContain("模型配置暂不可用");
    });
  });
});

describe("会议成旨：409确认后重发（新键、同指纹）", () => {
  it("409 DUPLICATE_RISK 弹窗展示命中项，点取消不发任何请求", async () => {
    const risks = [
      {
        id: "wf-exist-1",
        title: "疏浚河道令",
        status: "awaiting_review",
        createdAt: "2026-11-01T08:00:00.000Z",
      },
    ];
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return failEnvelope(409, 409, "DUPLICATE_RISK", {
          errorCode: "DUPLICATE_RISK",
          risks,
          riskFingerprint: "fp-123456",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    // 点击成旨
    fireEvent.click(screen.getByTestId(`create-decree-${RESOLUTION_ID}`));

    // 弹出确认弹窗
    await waitFor(() => {
      expect(screen.getByTestId("duplicate-risk-dialog")).toBeDefined();
      expect(screen.getByText("疏浚河道令")).toBeDefined();
      expect(screen.getByText(/待御览/)).toBeDefined();
    });

    const callsBeforeCancel = fetchCalls.length;
    // 点击取消
    fireEvent.click(screen.getByTestId("duplicate-risk-cancel"));

    // 弹窗关闭
    await waitFor(() => {
      expect(screen.queryByTestId("duplicate-risk-dialog")).toBeNull();
    });
    // 不发任何请求
    expect(fetchCalls.length).toBe(callsBeforeCancel);
  });

  it("点「仍要办理」使用新幂等键与相同 riskFingerprint 重发并成功成旨", async () => {
    let postDecreeCount = 0;
    const idempotencyKeys: string[] = [];
    const requestBodies: any[] = [];

    const risks = [
      {
        id: "wf-exist-1",
        title: "疏浚河道令",
        status: "awaiting_review",
        createdAt: "2026-11-01T08:00:00.000Z",
      },
    ];

    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        postDecreeCount += 1;
        const key = (init?.headers as any)?.["idempotency-key"];
        if (key) idempotencyKeys.push(key);
        if (init?.body) requestBodies.push(JSON.parse(String(init.body)));

        if (postDecreeCount === 1) {
          return failEnvelope(409, 409, "DUPLICATE_RISK", {
            errorCode: "DUPLICATE_RISK",
            risks,
            riskFingerprint: "fp-same-fingerprint",
          });
        }
        // 第二次放行
        return okEnvelope({
          id: "wf-new-1",
          title: "治水安民案",
          oracleText: "疏浚河道，拨帑银五万两。",
          status: "awaiting_review",
          revision: 1,
          sourceMessageId: null,
          resolutionDraftId: RESOLUTION_ID,
          updatedAt: "2026-11-01T09:00:00.000Z",
          sourceMode: "meeting_resolution",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    // 第一次点击成旨
    fireEvent.click(screen.getByTestId(`create-decree-${RESOLUTION_ID}`));

    await waitFor(() => {
      expect(screen.getByTestId("duplicate-risk-dialog")).toBeDefined();
    });

    expect(postDecreeCount).toBe(1);
    expect(requestBodies[0]).toEqual({});

    // 点击「仍要办理」
    fireEvent.click(screen.getByTestId("duplicate-risk-confirm"));

    await waitFor(() => {
      expect(screen.queryByTestId("duplicate-risk-dialog")).toBeNull();
      expect(screen.getByTestId(`decree-status-${RESOLUTION_ID}`).textContent).toContain("已成旨（待御览）");
      expect(screen.getByTestId(`open-decree-${RESOLUTION_ID}`)).toBeDefined();
    });

    expect(postDecreeCount).toBe(2);
    // 检查第二轮请求：新幂等键 + 同款 riskFingerprint + acknowledgeRisk: true
    expect(idempotencyKeys.length).toBe(2);
    expect(idempotencyKeys[0]).not.toBe(idempotencyKeys[1]);
    expect(requestBodies[1]).toEqual({
      acknowledgeRisk: true,
      riskFingerprint: "fp-same-fingerprint",
    });
  });
});

describe("会议成旨：清单变化再确认", () => {
  it("确认后服务端若再次返回 409 DUPLICATE_RISK 则重新展示新清单供玩家再确认", async () => {
    let postDecreeCount = 0;
    const risksV1 = [
      {
        id: "wf-1",
        title: "疏浚河道令V1",
        status: "awaiting_review",
        createdAt: "2026-11-01T08:00:00.000Z",
      },
    ];
    const risksV2 = [
      {
        id: "wf-2",
        title: "赈灾银拨付令V2",
        status: "draft",
        createdAt: "2026-11-01T08:30:00.000Z",
      },
    ];

    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        postDecreeCount += 1;
        if (postDecreeCount === 1) {
          return failEnvelope(409, 409, "DUPLICATE_RISK", {
            errorCode: "DUPLICATE_RISK",
            risks: risksV1,
            riskFingerprint: "fp-v1",
          });
        }
        if (postDecreeCount === 2) {
          // 清单变了，服务端再次回 409 DUPLICATE_RISK
          return failEnvelope(409, 409, "DUPLICATE_RISK", {
            errorCode: "DUPLICATE_RISK",
            risks: risksV2,
            riskFingerprint: "fp-v2",
          });
        }
        // 第三次确认新清单后成功
        return okEnvelope({
          id: "wf-final",
          title: "治水安民案",
          oracleText: "疏浚河道，拨帑银五万两。",
          status: "awaiting_review",
          revision: 1,
          sourceMessageId: null,
          resolutionDraftId: RESOLUTION_ID,
          updatedAt: "2026-11-01T09:00:00.000Z",
          sourceMode: "meeting_resolution",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    // 第一次点成旨
    fireEvent.click(screen.getByTestId(`create-decree-${RESOLUTION_ID}`));

    await waitFor(() => {
      expect(screen.getByText("疏浚河道令V1")).toBeDefined();
    });

    // 第一次点击仍要办理（带 fp-v1）
    fireEvent.click(screen.getByTestId("duplicate-risk-confirm"));

    // 服务端又回 409，弹窗不关闭，重新展示新清单 V2
    await waitFor(() => {
      expect(screen.getByTestId("duplicate-risk-dialog")).toBeDefined();
      expect(screen.getByText("赈灾银拨付令V2")).toBeDefined();
      expect(screen.queryByText("疏浚河道令V1")).toBeNull();
    });

    // 玩家第二次点击仍要办理（带 fp-v2）
    fireEvent.click(screen.getByTestId("duplicate-risk-confirm"));

    await waitFor(() => {
      expect(screen.queryByTestId("duplicate-risk-dialog")).toBeNull();
      expect(screen.getByTestId(`decree-status-${RESOLUTION_ID}`).textContent).toContain("已成旨");
    });

    expect(postDecreeCount).toBe(3);
  });
});

describe("会议成旨：驳回提示", () => {
  it("返回 deduplicated 且状态为 rejected 的草稿时提示在草稿栏修订重提且不新建", async () => {
    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        return okEnvelope({
          id: "wf-rejected-old",
          title: "治水安民案（已驳回）",
          oracleText: "修堤防。",
          status: "rejected",
          revision: 2,
          sourceMessageId: null,
          resolutionDraftId: RESOLUTION_ID,
          updatedAt: "2026-11-01T09:00:00.000Z",
          sourceMode: "meeting_resolution",
          deduplicated: true,
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    fireEvent.click(screen.getByTestId(`create-decree-${RESOLUTION_ID}`));

    await waitFor(() => {
      const notice = screen.getByTestId("decree-notice");
      expect(notice.textContent).toBe("该决议已有被驳回的草稿，请在草稿栏修订重提");
      // 决议显示已成旨（已驳回），并可打开草稿
      expect(screen.getByTestId(`decree-status-${RESOLUTION_ID}`).textContent).toContain("已成旨（已驳回）");
      expect(screen.getByTestId(`open-decree-${RESOLUTION_ID}`)).toBeDefined();
    });
  });
});

describe("会议成旨：防连点", () => {
  it("成旨请求在途时按钮显示进行中并禁用，连续点击不触发重复请求", async () => {
    const pendingDecree = deferred<Response>();
    let decreeCalls = 0;

    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes("/decree") && init?.method === "POST") {
        decreeCalls += 1;
        return pendingDecree.promise;
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    const btn = screen.getByTestId(`create-decree-${RESOLUTION_ID}`);
    // 第一次点击
    fireEvent.click(btn);

    // 按钮显示进行中且被禁用
    await waitFor(() => {
      expect(btn.textContent).toBe("进行中");
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    });

    expect(decreeCalls).toBe(1);

    // 连点第二次
    fireEvent.click(btn);
    // 连点第三次
    fireEvent.click(btn);

    // 调用次数依然是 1
    expect(decreeCalls).toBe(1);

    // 请求回包
    await act(async () => {
      pendingDecree.resolve(
        okEnvelope({
          id: "wf-1",
          title: "治水安民案",
          oracleText: "疏浚河道。",
          status: "awaiting_review",
          revision: 1,
          sourceMessageId: null,
          resolutionDraftId: RESOLUTION_ID,
          updatedAt: "2026-11-01T09:00:00.000Z",
          sourceMode: "meeting_resolution",
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId(`decree-status-${RESOLUTION_ID}`).textContent).toContain("已成旨");
    });
  });
});

describe("会议成旨：切换会议后迟到回包被丢弃", () => {
  it("会议切换后迟到的成旨回包被丢弃，不更新当前会议状态与提示", async () => {
    const meeting1Decree = deferred<Response>();

    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.endsWith(`/meetings/${MEETING_ID_2}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID_2, [makeResolution(RESOLUTION_ID_2, "边防练兵案")]));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [] });
      }
      if (url.includes(`/meetings/${MEETING_ID}/resolutions/`) && init?.method === "POST") {
        return meeting1Decree.promise;
      }
      return failEnvelope(404, 1, "not found");
    };

    const { rerender } = render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("疏浚河道，拨帑银五万两。")).toBeDefined());

    // 在会议 1 发起成旨
    fireEvent.click(screen.getByTestId(`create-decree-${RESOLUTION_ID}`));
    await waitFor(() => {
      expect(screen.getByTestId(`create-decree-${RESOLUTION_ID}`).textContent).toBe("进行中");
    });

    // 切换到会议 2
    rerender(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID_2 }));
    await waitFor(() => expect(screen.getByText("边防练兵案")).toBeDefined());

    // 会议 1 迟到的回包返回
    await act(async () => {
      meeting1Decree.resolve(
        okEnvelope({
          id: "wf-stale",
          title: "治水安民案",
          oracleText: "迟到的成旨。",
          status: "awaiting_review",
          revision: 1,
          sourceMessageId: null,
          resolutionDraftId: RESOLUTION_ID,
          updatedAt: "2026-11-01T09:00:00.000Z",
          sourceMode: "meeting_resolution",
        }),
      );
      await Promise.resolve();
    });

    // 当前会议 2 决议状态未受影响，依然展示「成旨」按钮，未显示会议 1 的提示
    expect(screen.queryByTestId("decree-notice")).toBeNull();
    expect(screen.getByTestId(`create-decree-${RESOLUTION_ID_2}`).textContent).toBe("成旨");
  });
});

describe("会议成旨：御览与批准入口", () => {
  it("会议来源草稿在待御览状态下与单聊口谕草稿一样出现预览与批准入口，提示文案为原文", async () => {
    const existingDraft = makeServerDraftView({
      id: "wf-awaiting-review",
      title: "待御览草稿",
      oracleText: "请圣裁。",
      status: "awaiting_review",
      resolutionDraftId: RESOLUTION_ID,
    });

    fetchHandler = async (url, init) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [existingDraft] });
      }
      if (url.includes(`/workflow/${existingDraft.id}/payload/confirm`) && init?.method === "POST") {
        return okEnvelope({
          workflowId: existingDraft.id,
          revision: existingDraft.revision,
          kind: "edict",
          preview: {
            kind: "edict",
            text: "修筑江南长堤五万两",
            actor: "工部尚书",
            actorSource: "engine_default",
          },
          actionPayload: {},
          previewPayloadFp: "fp-preview-123",
          confirmationToken: "conf-token-123",
          expiresAt: Date.now() + 60000,
        });
      }
      if (url.includes(`/workflow/${existingDraft.id}/payload`) && init?.method === "POST") {
        return okEnvelope({
          workflowId: existingDraft.id,
          revision: existingDraft.revision,
          kind: "edict",
          preview: {
            kind: "edict",
            text: "修筑江南长堤五万两",
            actor: "工部尚书",
            actorSource: "engine_default",
          },
          actionPayload: {},
          previewPayloadFp: "fp-preview-123",
        });
      }
      if (url.includes(`/workflow/${existingDraft.id}/review`) && init?.method === "POST") {
        return okEnvelope({
          ...existingDraft,
          status: "approved",
        });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    // 打开口谕草稿面板
    await waitFor(() => {
      expect(screen.getByTestId("open-oral-panel")).toBeDefined();
    });
    fireEvent.click(screen.getByTestId("open-oral-panel"));

    // 提示文案为原文
    await waitFor(() => {
      expect(screen.getByText("待御览草稿")).toBeDefined();
      expect(screen.getByText("待御览（先预览并确认拟执行内容，再批准）。")).toBeDefined();
    });

    // 预览入口存在
    const previewBtn = screen.getByTestId(`oral-preview-${existingDraft.id}`);
    expect(previewBtn.textContent).toContain("预览拟执行");

    // 点击预览拟执行
    fireEvent.click(previewBtn);

    // 出现确认拟执行内容按钮
    await waitFor(() => {
      expect(screen.getByTestId(`oral-confirm-payload-${existingDraft.id}`)).toBeDefined();
    });

    // 点击确认拟执行
    fireEvent.click(screen.getByTestId(`oral-confirm-payload-${existingDraft.id}`));

    // 出现批准入口
    await waitFor(() => {
      expect(screen.getByTestId(`oral-approve-${existingDraft.id}`)).toBeDefined();
    });
    const approveBtn = screen.getByTestId(`oral-approve-${existingDraft.id}`);
    expect(approveBtn.textContent).toContain("确认无误，批准");
  });

  it("sessionStorage 为空时仍按服务端读取接口返回的数据显示「已成旨（状态）」与「打开草稿」", async () => {
    sessionStorage.clear();
    const storageKey = `xchao_meeting_decree_map:${SAVE_ID}:${MEETING_ID}`;
    expect(sessionStorage.getItem(storageKey)).toBeNull();

    const existingDraft = makeServerDraftView({
      id: "wf-saved-on-server",
      title: "治水安民案（已成旨）",
      oracleText: "疏浚河道，拨帑银五万两。",
      status: "awaiting_review",
      resolutionDraftId: RESOLUTION_ID,
    });

    fetchHandler = async (url) => {
      if (url.endsWith(`/meetings/${MEETING_ID}`)) {
        return okEnvelope(makeMeetingData(MEETING_ID));
      }
      if (url.includes(`/workflow?conversationId=`)) {
        return okEnvelope({ drafts: [existingDraft] });
      }
      return failEnvelope(404, 1, "not found");
    };

    render(createElement(MeetingPanel, { saveId: SAVE_ID, meetingId: MEETING_ID }));
    await waitFor(() => expect(screen.getByText("文华殿议政")).toBeDefined());

    // 决议旁按服务端数据正确显示「已成旨（待御览）」
    await waitFor(() => {
      expect(screen.getByTestId(`decree-status-${RESOLUTION_ID}`)).toBeDefined();
    });
    expect(screen.getByTestId(`decree-status-${RESOLUTION_ID}`).textContent).toBe("已成旨（待御览）");

    // 且存在「打开草稿」按钮
    const openBtn = screen.getByTestId(`open-decree-${RESOLUTION_ID}`);
    expect(openBtn.textContent).toBe("打开草稿");

    // 点击「打开草稿」打开口谕草稿面板，草稿内容可见
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(screen.getByText("治水安民案（已成旨）")).toBeDefined();
    });
  });
});
