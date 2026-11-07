// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OralDecreePanel,
  type OralDecreeRoster,
  type OralDecreeRosterItem,
} from "@/app/court/[saveId]/characters/oral-decree-panel";
import type { WorkflowDraft, WorkflowPayloadPreview } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDraft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    id: "draft-actor-1",
    title: "测试口谕草稿",
    oracleText: "测试口谕正文",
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

const TEST_ROSTER: OralDecreeRosterItem[] = [
  { name: "张居正", post: "内阁首辅" },
  { name: "王崇古", post: "兵部尚书" },
  { name: "海瑞", post: "左佥都御史" },
];

function openEdictPreview(): WorkflowPayloadPreview {
  const plan = {
    title: "开仓赈灾",
    actor: "张居正",
    ops: [{ op: "spend", src: "太仓", tier: "中" }],
  };
  return {
    kind: "edict",
    argv: ["open", "--plan", JSON.stringify(plan)],
    text: "开放旨意：开仓赈灾；主办 张居正",
    actor: "张居正",
    actorSource: "payload",
    estimate: {
      cost: 20,
      benefit: 30,
      factor: 1,
      verdict: "平",
      dc: 15,
      dc_parts: { base: 10, cost: 5 },
      hurt: [],
      repeat: 0,
      isExtreme: false,
      isShiwai: false,
      note: "估价仅供参考，实际由引擎结算时的世界决定",
    },
    estimateVersion: 10,
  };
}

function renderPanel(
  drafts: WorkflowDraft[],
  options?: {
    roster?: OralDecreeRoster;
    onReload?: () => void;
  },
) {
  const onReload = options?.onReload ?? vi.fn();
  const view = render(
    createElement(OralDecreePanel, {
      open: true,
      saveId: SAVE_ID,
      conversationId: "conv-1",
      drafts,
      loading: false,
      busy: null,
      failure: null,
      loadError: null,
      onReload,
      onClose: () => {},
      onUpdate: async () => true,
      onWithdraw: async () => true,
      onReject: async () => true,
      roster: options?.roster ?? TEST_ROSTER,
    }),
  );
  return { ...view, onReload };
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

describe("开放旨意选择主办人界面交互", () => {
  it("needsActor 时显示选择器且不显示“预览拟执行”", () => {
    const draft = makeDraft({ needsActor: true });
    const { getByTestId, queryByTestId } = renderPanel([draft]);

    const selectBox = getByTestId(`oral-actor-select-box-${draft.id}`);
    expect(selectBox).toBeDefined();

    const prompt = getByTestId(`oral-actor-prompt-${draft.id}`);
    expect(prompt.textContent).toBe("请先选择主办人");

    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    expect(select).toBeDefined();
    expect(select.value).toBe("");

    const options = Array.from(select.options).map((opt) => opt.text);
    expect(options).toEqual([
      "请选择主办人",
      "王崇古（兵部尚书）",
      "张居正（内阁首辅）",
      "海瑞（左佥都御史）",
    ]);

    expect(queryByTestId(`oral-preview-${draft.id}`)).toBeNull();
  });

  it("未选时确定禁用", () => {
    const draft = makeDraft({ needsActor: true });
    const { getByTestId } = renderPanel([draft]);

    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    const submitBtn = getByTestId(`oral-actor-submit-${draft.id}`) as HTMLButtonElement;

    expect(select.value).toBe("");
    expect(submitBtn.disabled).toBe(true);
  });

  it("选择后只调用一次 PATCH 且带 expectedRevision 与 openActor", async () => {
    const draft = makeDraft({ needsActor: true, revision: 3 });
    const patchCalls: Array<{ url: string; method: string; body: unknown; headers: unknown }> = [];

    let resolvePatch!: (value: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes(`/workflow/${draft.id}/draft`) && init?.method === "PATCH") {
          patchCalls.push({
            url,
            method: init.method,
            body: init.body ? JSON.parse(String(init.body)) : null,
            headers: init.headers,
          });
          return patchPromise;
        }
        return json({ ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId } = renderPanel([draft]);

    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    const submitBtn = getByTestId(`oral-actor-submit-${draft.id}`) as HTMLButtonElement;

    fireEvent.change(select, { target: { value: "王崇古" } });
    expect(submitBtn.disabled).toBe(false);

    // 触发提交
    fireEvent.click(submitBtn);

    // 提交在途状态：按钮文案变为设置中…且被禁用
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe("设置中…");

    // 防连点：再次点击不触发第二次 fetch
    fireEvent.click(submitBtn);
    expect(patchCalls.length).toBe(1);
    const firstCall = patchCalls[0]!;

    expect(firstCall.url).toBe(`/api/saves/${SAVE_ID}/workflow/${draft.id}/draft`);
    expect(firstCall.body).toEqual({
      expectedRevision: 3,
      openActor: "王崇古",
    });

    // 解析请求
    resolvePatch(
      json({
        ok: true,
        code: 0,
        data: {
          ...draft,
          revision: 4,
          needsActor: false,
        },
      }),
    );

    await waitFor(() => {
      expect(submitBtn.textContent).toBe("确定");
    });
  });

  it("成功后刷新并进入预览流程", async () => {
    const draft = makeDraft({ needsActor: true, revision: 2 });
    const onReload = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes(`/workflow/${draft.id}/draft`) && init?.method === "PATCH") {
          return json({
            ok: true,
            code: 0,
            data: {
              ...draft,
              revision: 3,
              needsActor: false,
            },
          });
        }
        return json({ ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, rerender, queryByTestId } = renderPanel([draft], { onReload });

    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    const submitBtn = getByTestId(`oral-actor-submit-${draft.id}`) as HTMLButtonElement;

    fireEvent.change(select, { target: { value: "张居正" } });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(onReload).toHaveBeenCalledTimes(1);
    });

    // 模拟服务端刷新后的草稿列表：needsActor 变为 false，revision 自增
    const updatedDraft = { ...draft, revision: 3, needsActor: false };
    rerender(
      createElement(OralDecreePanel, {
        open: true,
        saveId: SAVE_ID,
        conversationId: "conv-1",
        drafts: [updatedDraft],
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

    // 主办人选择器消失，恢复正常的“预览拟执行”流程
    expect(queryByTestId(`oral-actor-select-box-${draft.id}`)).toBeNull();
    expect(getByTestId(`oral-preview-${draft.id}`)).toBeDefined();
  });

  it("失败保留选择并显示原因", async () => {
    const draft = makeDraft({ needsActor: true, revision: 2 });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes(`/workflow/${draft.id}/draft`) && init?.method === "PATCH") {
          return json(
            {
              ok: false,
              code: 400,
              error: "主办须为在朝大臣，该大臣已去职",
              errorCode: "ACTOR_INVALID",
            },
            400,
          );
        }
        return json({ ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId } = renderPanel([draft]);

    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    const submitBtn = getByTestId(`oral-actor-submit-${draft.id}`) as HTMLButtonElement;

    fireEvent.change(select, { target: { value: "海瑞" } });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      const errorMsg = getByTestId(`oral-actor-error-${draft.id}`);
      expect(errorMsg.textContent).toBe("主办须为在朝大臣，该大臣已去职");
    });

    // 失败时不丢失已选中的人选
    expect(select.value).toBe("海瑞");
    // 按钮恢复可用状态
    expect(submitBtn.disabled).toBe(false);
  });

  it("PAYLOAD_INCOMPLETE missing [\"actor\"] 触发同一选择器", async () => {
    // 初始 needsActor 为 false，正常展示“预览拟执行”
    const draft = makeDraft({ needsActor: false });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/payload")) {
          return json(
            {
              ok: false,
              code: 400,
              error: "主办须为在朝大臣（收到：None）",
              data: {
                errorCode: "PAYLOAD_INCOMPLETE",
                missing: ["actor"],
              },
            },
            400,
          );
        }
        return json({ ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, queryByTestId } = renderPanel([draft]);

    const previewBtn = getByTestId(`oral-preview-${draft.id}`);
    expect(previewBtn).toBeDefined();
    expect(queryByTestId(`oral-actor-select-box-${draft.id}`)).toBeNull();

    // 点击预览，服务端返回 PAYLOAD_INCOMPLETE 且 missing 含 actor
    fireEvent.click(previewBtn);

    await waitFor(() => {
      // 触发选择器展示，且不显示通用错误
      const selectBox = getByTestId(`oral-actor-select-box-${draft.id}`);
      expect(selectBox).toBeDefined();
      const errorMsg = getByTestId(`oral-actor-error-${draft.id}`);
      expect(errorMsg.textContent).toBe("主办须为在朝大臣（收到：None）");
    });

    // 通用 payload 错误处应为空
    expect(queryByTestId(`oral-payload-error-${draft.id}`)).toBeNull();
  });

  it("选择后旧预览/确认作废", async () => {
    const draft = makeDraft({ needsActor: false, revision: 1 });
    const previewData = openEdictPreview();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/payload") && init?.method === "POST") {
          return json({
            ok: true,
            code: 0,
            data: {
              workflowId: draft.id,
              revision: 1,
              kind: "edict",
              previewPayloadFp: "fp-1234",
              preview: previewData,
            },
          });
        }
        if (url.endsWith("/payload/confirm") && init?.method === "POST") {
          return json({
            ok: true,
            code: 0,
            data: {
              workflowId: draft.id,
              revision: 1,
              confirmationToken: "token-abc-123",
              preview: previewData,
            },
          });
        }
        if (url.includes(`/workflow/${draft.id}/draft`) && init?.method === "PATCH") {
          return json({
            ok: true,
            code: 0,
            data: {
              ...draft,
              revision: 2,
              needsActor: false,
            },
          });
        }
        return json({ ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, queryByTestId, rerender } = renderPanel([draft]);

    // 1. 预览
    fireEvent.click(getByTestId(`oral-preview-${draft.id}`));
    await waitFor(() => {
      expect(getByTestId(`oral-confirm-payload-${draft.id}`)).toBeDefined();
    });

    // 2. 确认
    fireEvent.click(getByTestId(`oral-confirm-payload-${draft.id}`));
    await waitFor(() => {
      expect(getByTestId(`oral-approve-${draft.id}`)).toBeDefined();
    });

    // 3. 此时假定草稿需要重新设置主办人（例如通过传入 needsActor: true）
    const needsActorDraft = { ...draft, needsActor: true };
    rerender(
      createElement(OralDecreePanel, {
        open: true,
        saveId: SAVE_ID,
        conversationId: "conv-1",
        drafts: [needsActorDraft],
        loading: false,
        busy: null,
        failure: null,
        loadError: null,
        onReload: vi.fn(),
        onClose: () => {},
        onUpdate: async () => true,
        onWithdraw: async () => true,
        onReject: async () => true,
        roster: TEST_ROSTER,
      }),
    );

    const select = getByTestId(`oral-actor-select-${draft.id}`) as HTMLSelectElement;
    const submitBtn = getByTestId(`oral-actor-submit-${draft.id}`) as HTMLButtonElement;

    fireEvent.change(select, { target: { value: "王崇古" } });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      // 提交设置主办人后，原有的旧确认/批准状态已从 payloadFlows 中清除作废
      expect(queryByTestId(`oral-approve-${draft.id}`)).toBeNull();
    });

    // 刷新为 needsActor: false 后，旧批准入口依然不在，而是需要重新预览
    const refreshedDraft = { ...draft, revision: 2, needsActor: false };
    rerender(
      createElement(OralDecreePanel, {
        open: true,
        saveId: SAVE_ID,
        conversationId: "conv-1",
        drafts: [refreshedDraft],
        loading: false,
        busy: null,
        failure: null,
        loadError: null,
        onReload: vi.fn(),
        onClose: () => {},
        onUpdate: async () => true,
        onWithdraw: async () => true,
        onReject: async () => true,
        roster: TEST_ROSTER,
      }),
    );

    expect(queryByTestId(`oral-approve-${draft.id}`)).toBeNull();
    expect(getByTestId(`oral-preview-${draft.id}`)).toBeDefined();
  });

  it("needsActor 为 false 时不显示选择器", () => {
    const draft = makeDraft({ needsActor: false });
    const { queryByTestId, getByTestId } = renderPanel([draft]);

    expect(queryByTestId(`oral-actor-select-box-${draft.id}`)).toBeNull();
    expect(getByTestId(`oral-preview-${draft.id}`)).toBeDefined();
  });

  it("批准入口仍只出现在预览并确认之后", async () => {
    const draft = makeDraft({ needsActor: false, status: "awaiting_review" });
    const previewData = openEdictPreview();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/payload") && init?.method === "POST") {
          return json({
            ok: true,
            code: 0,
            data: {
              workflowId: draft.id,
              revision: 1,
              kind: "edict",
              previewPayloadFp: "fp-1234",
              preview: previewData,
            },
          });
        }
        if (url.endsWith("/payload/confirm") && init?.method === "POST") {
          return json({
            ok: true,
            code: 0,
            data: {
              workflowId: draft.id,
              revision: 1,
              confirmationToken: "token-abc-123",
              preview: previewData,
            },
          });
        }
        return json({ ok: true, code: 0, data: {} });
      }),
    );

    const { getByTestId, queryByTestId } = renderPanel([draft]);

    // 步骤 1：尚未预览前，没有批准入口
    expect(queryByTestId(`oral-approve-${draft.id}`)).toBeNull();
    expect(getByTestId(`oral-preview-${draft.id}`)).toBeDefined();

    // 步骤 2：预览后但未确认前，显示确认按钮，依然没有批准入口
    fireEvent.click(getByTestId(`oral-preview-${draft.id}`));
    await waitFor(() => {
      expect(getByTestId(`oral-confirm-payload-${draft.id}`)).toBeDefined();
    });
    expect(queryByTestId(`oral-approve-${draft.id}`)).toBeNull();

    // 步骤 3：确认后，才显示批准入口
    fireEvent.click(getByTestId(`oral-confirm-payload-${draft.id}`));
    await waitFor(() => {
      expect(getByTestId(`oral-approve-${draft.id}`)).toBeDefined();
    });
  });
});
