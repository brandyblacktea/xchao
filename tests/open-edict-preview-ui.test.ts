// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import type { WorkflowDraft, WorkflowPayloadPreview } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import { executionSuccessNotice, formatOpenOpHuman } from "@/lib/workflow/ui";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function openEdictPreview(): WorkflowPayloadPreview {
  const plan = {
    title: "修缮太庙",
    actor: "工部尚书",
    ops: [
      { op: "project", name: "太庙修缮", kind: "工程", tier: "中" },
      { op: "adj", key: "人心", dir: "升", tier: "小" },
      { op: "decree", name: "祭祀例", tier: "小" },
      { op: "favor", who: "礼部侍郎", dir: "加恩", tier: "小" },
      { op: "story", tier: "小" },
      { op: "spend", src: "太仓", tier: "中" },
    ],
  };
  return {
    kind: "edict",
    argv: ["open", "--plan", JSON.stringify(plan)],
    text: "开放旨意：修缮太庙；主办 工部尚书",
    actor: "工部尚书",
    actorSource: "payload",
    estimate: {
      cost: 30,
      benefit: 45,
      factor: 0.8,
      verdict: "折",
      dc: 18,
      dc_parts: { base: 12, cost: 6 },
      hurt: ["清流", "勋贵"],
      repeat: 2,
      isExtreme: false,
      isShiwai: false,
      note: "估价仅供参考，实际由引擎结算时的世界决定",
    },
    estimateVersion: 42,
  };
}

function renderPanel(drafts: WorkflowDraft[], onReload = vi.fn()) {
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

describe("开放旨意口谕草稿界面展示", () => {
  it("估价展示字段齐全且带“仅供参考”", async () => {
    const previewData = openEdictPreview();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-open-1",
            revision: 2,
            kind: "edict",
            preview: previewData,
            actionPayload: { argv: previewData.argv },
            previewPayloadFp: "fp-open-1",
            estimate: previewData.estimate,
            estimateVersion: previewData.estimateVersion,
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft: WorkflowDraft = {
      id: "draft-open-1",
      title: "修缮太庙谕",
      oracleText: "太庙年久失修，着工部从太仓支银三十万两速行修葺。",
      status: "awaiting_review",
      revision: 2,
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: {
            title: "修缮太庙",
            actor: "工部尚书",
            ops: [
              { op: "project", name: "太庙修缮", kind: "工程", tier: "中" },
              { op: "adj", key: "人心", dir: "升", tier: "小" },
              { op: "decree", name: "祭祀例", tier: "小" },
              { op: "favor", who: "礼部侍郎", dir: "加恩", tier: "小" },
              { op: "story", tier: "小" },
              { op: "spend", src: "太仓", tier: "中" },
            ],
          },
        },
      },
    };

    const view = renderPanel([draft]);
    const previewButton = view.getByTestId("oral-preview-draft-open-1");
    expect(previewButton).toBeTruthy();
    fireEvent.click(previewButton);

    await waitFor(() => expect(view.getByTestId("oral-estimate-box")).toBeTruthy());
    const estimateBox = view.getByTestId("oral-estimate-box");

    // 字段齐全性验证
    expect(estimateBox.textContent).toContain("预估 DC18");
    expect(estimateBox.textContent).toContain("代价 30");
    expect(estimateBox.textContent).toContain("收益 45");
    expect(estimateBox.textContent).toContain("折 0.8（收益过大，按守恒折减）");
    expect(estimateBox.textContent).toContain("伤派系：清流、勋贵");
    expect(estimateBox.textContent).toContain("递减提示：同类六旬内已重复 2 次（收益递减）");
    expect(estimateBox.textContent).toContain("估价仅供参考，实际由引擎结算时的世界决定");
    expect(estimateBox.textContent).toContain("估价依据存档版本 42");

    // 原语人话验证（不得展示原始 JSON argv）
    expect(view.queryByTestId("oral-payload-argv")).toBeNull();
    const opsBox = view.getByTestId("oral-open-ops");
    expect(opsBox.textContent).toContain("多旬事项 · 太庙修缮（中）");
    expect(opsBox.textContent).toContain("调某项 · 人心 升（小）");
    expect(opsBox.textContent).toContain("长期政令 · 祭祀例（小）");
    expect(opsBox.textContent).toContain("人事好恶 · 礼部侍郎 加恩（小）");
    expect(opsBox.textContent).toContain("纯礼仪（小）");
    expect(opsBox.textContent).toContain("支出 · 太仓（中）");
  });

  it("isExtreme/isShiwai 提示", async () => {
    const extremePreview = openEdictPreview();
    if (extremePreview.estimate) {
      extremePreview.estimate.isExtreme = true;
      extremePreview.estimate.isShiwai = true;
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-extreme-1",
            revision: 1,
            kind: "edict",
            preview: extremePreview,
            actionPayload: { argv: extremePreview.argv },
            previewPayloadFp: "fp-extreme-1",
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft: WorkflowDraft = {
      id: "draft-extreme-1",
      title: "极端世外大计",
      oracleText: "变法改制，封禅求仙。",
      status: "awaiting_review",
      revision: 1,
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: { title: "极端世外大计", ops: [{ op: "project", name: "改制" }] },
        },
      },
    };

    const view = renderPanel([draft]);
    fireEvent.click(view.getByTestId("oral-preview-draft-extreme-1"));

    await waitFor(() => expect(view.getByTestId("oral-estimate-extreme")).toBeTruthy());
    expect(view.getByTestId("oral-estimate-extreme").textContent).toContain(
      "此旨为国本大计，批准后先开廷议，不会立即动工",
    );
    expect(view.getByTestId("oral-estimate-shiwai").textContent).toContain(
      "此旨涉世外，程序不判准驳，批准后挂待内阁票拟、司礼监批红，呈皇上裁定",
    );
  });

  it("unverified 标", () => {
    const unverifiedDraft: WorkflowDraft = {
      id: "draft-unverified-1",
      title: "待校验口谕",
      oracleText: "引擎超时时起草的草稿",
      status: "awaiting_review",
      revision: 1,
      actionPayload: {
        proposal: {
          kind: "edict_open",
          unverified: true,
          plan: { title: "待校验方案", ops: [] },
        },
      },
    };

    const normalDraft: WorkflowDraft = {
      id: "draft-normal-1",
      title: "已校验口谕",
      oracleText: "起草时已完成校验的草稿",
      status: "awaiting_review",
      revision: 1,
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: { title: "已校验方案", ops: [] },
        },
      },
    };

    const view = renderPanel([unverifiedDraft, normalDraft]);
    const unverifiedBadge = view.getByTestId("oral-unverified-draft-unverified-1");
    expect(unverifiedBadge).toBeTruthy();
    expect(unverifiedBadge.textContent).toBe("未校验");

    expect(view.queryByTestId("oral-unverified-draft-normal-1")).toBeNull();
  });

  it("无 proposal 有 rejectReason（含“暂不能由系统执行”且无“预览拟执行”按钮）", () => {
    const rejectedDraft: WorkflowDraft = {
      id: "draft-rejected-1",
      title: "荒唐决议草稿",
      oracleText: "天降祥瑞，免天下赋税三年。",
      status: "awaiting_review",
      revision: 1,
      actionPayload: {
        rejectReason: "所耗过巨，国库空虚无从施行",
      },
    };

    const view = renderPanel([rejectedDraft]);

    // 隐藏“预览拟执行”按钮
    expect(view.queryByTestId("oral-preview-draft-rejected-1")).toBeNull();

    // 展示暂不能由系统执行文案
    const rejectedNotice = view.getByTestId("oral-payload-rejected-draft-rejected-1");
    expect(rejectedNotice.textContent).toBe(
      "此决议暂不能由系统执行：所耗过巨，国库空虚无从施行。可自行在回合里下旨办理。",
    );

    // 不包含红字“缺少：proposal”
    expect(view.container.textContent).not.toContain("缺少：proposal");
  });

  it("无 proposal 无原因保持原提示", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json(
          {
            ok: false,
            code: 2,
            error: "缺少可执行提案",
            data: {
              errorCode: "PAYLOAD_INCOMPLETE",
              missing: ["proposal"],
            },
          },
          400,
        );
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draftWithoutProposal: WorkflowDraft = {
      id: "draft-no-prop-1",
      title: "普通无提案草稿",
      oracleText: "随口一说并无提案",
      status: "awaiting_review",
      revision: 1,
      actionPayload: {},
    };

    const view = renderPanel([draftWithoutProposal]);

    // 没有 rejectReason 时，保持原提示：“预览拟执行”按钮存在
    const previewBtn = view.getByTestId("oral-preview-draft-no-prop-1");
    expect(previewBtn).toBeTruthy();

    fireEvent.click(previewBtn);

    // 失败时保持原提示（缺少：proposal）
    await waitFor(() =>
      expect(view.getByTestId("oral-payload-error-draft-no-prop-1")).toBeTruthy(),
    );
    expect(view.getByTestId("oral-payload-error-draft-no-prop-1").textContent).toContain(
      "缺少：proposal",
    );
  });

  it("PAYLOAD_INVALID 展示原因且输入保留", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json(
          {
            ok: false,
            code: 2,
            error: "开放旨意校验未通过",
            data: {
              errorCode: "PAYLOAD_INVALID",
              reason: "此乃白得之利，朝廷不予采纳",
            },
          },
          400,
        );
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft: WorkflowDraft = {
      id: "draft-invalid-1",
      title: "白得之利草稿",
      oracleText: "无本生利十万两",
      status: "awaiting_review",
      revision: 1,
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: { title: "白得之利", ops: [] },
        },
      },
    };

    const view = renderPanel([draft]);

    // 1. 触发预览，收到 PAYLOAD_INVALID
    fireEvent.click(view.getByTestId("oral-preview-draft-invalid-1"));

    await waitFor(() =>
      expect(view.getByTestId("oral-payload-error-draft-invalid-1")).toBeTruthy(),
    );
    // 展示 data.reason
    expect(view.getByTestId("oral-payload-error-draft-invalid-1").textContent).toBe(
      "此乃白得之利，朝廷不予采纳",
    );

    // 2. 用户在编辑区输入内容，验证已有草稿文本和输入均完整保留，不清空
    fireEvent.click(view.getByText("修改"));
    const textInput = view.getByTestId("oral-edit-text") as HTMLTextAreaElement;
    expect(textInput.value).toBe("无本生利十万两");
    fireEvent.change(textInput, { target: { value: "玩家修改后的口谕原文" } });
    expect(textInput.value).toBe("玩家修改后的口谕原文");

    // 绝不是“网络错误”
    expect(view.container.textContent).not.toContain("网络错误");
  });

  it("pendingNotice 两种提示", () => {
    // 纯函数逻辑验证
    expect(executionSuccessNotice("待廷议")).toBe(
      "已受理，待廷议：世界已写入，后续由圣裁决定",
    );
    expect(executionSuccessNotice("待票拟")).toBe(
      "已受理，待票拟：世界已写入，后续由圣裁决定",
    );
    expect(executionSuccessNotice(undefined)).toBe("已办结");
    expect(executionSuccessNotice(null)).toBe("已办结");

    // 卡片展示验证
    const approvedTingyi: WorkflowDraft = {
      id: "draft-app-1",
      title: "待廷议旨意",
      oracleText: "开廷议公决",
      status: "approved",
      revision: 3,
      pendingNotice: "待廷议",
    };

    const approvedPiaoni: WorkflowDraft = {
      id: "draft-app-2",
      title: "待票拟旨意",
      oracleText: "挂待内阁票拟",
      status: "approved",
      revision: 3,
      pendingNotice: "待票拟",
    };

    const view = renderPanel([approvedTingyi, approvedPiaoni]);

    const card1 = view.getByTestId("oral-approved-draft-app-1");
    expect(card1.textContent).toBe("已受理，待廷议：世界已写入，后续由圣裁决定");
    expect(card1.textContent).not.toContain("已办结");

    const card2 = view.getByTestId("oral-approved-draft-app-2");
    expect(card2.textContent).toBe("已受理，待票拟：世界已写入，后续由圣裁决定");
    expect(card2.textContent).not.toContain("已办结");
  });

  it("批准入口仍只出现在待御览且预览通过之后（别把已有规则弄坏：批准前必须预览并确认）", async () => {
    const previewData = openEdictPreview();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload/confirm")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-flow-1",
            revision: 2,
            kind: "edict",
            preview: previewData,
            actionPayload: { argv: previewData.argv },
            previewPayloadFp: "fp-flow-1",
            confirmationToken: "token-verified-123",
          },
        });
      }
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-flow-1",
            revision: 2,
            kind: "edict",
            preview: previewData,
            actionPayload: { argv: previewData.argv },
            previewPayloadFp: "fp-flow-1",
            estimate: previewData.estimate,
          },
        });
      }
      if (url.endsWith("/review")) {
        return json({
          ok: true,
          code: 0,
          data: { id: "draft-flow-1", revision: 3, status: "approved" },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft: WorkflowDraft = {
      id: "draft-flow-1",
      title: "修缮太庙流程测试",
      oracleText: "太庙修缮",
      status: "awaiting_review",
      revision: 2,
      actionPayload: {
        proposal: {
          kind: "edict_open",
          plan: { title: "修缮太庙", ops: [] },
        },
      },
    };

    const view = renderPanel([draft]);

    // 1. 初始状态：无批准按钮
    expect(view.queryByTestId("oral-approve-draft-flow-1")).toBeNull();

    // 2. 点击预览拟执行
    fireEvent.click(view.getByTestId("oral-preview-draft-flow-1"));
    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());

    // 预览通过但未确认：依然无批准按钮！
    expect(view.queryByTestId("oral-approve-draft-flow-1")).toBeNull();
    expect(view.getByTestId("oral-confirm-payload-draft-flow-1")).toBeTruthy();

    // 3. 点击确认拟执行
    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-flow-1"));
    await waitFor(() =>
      expect(view.getByTestId("oral-approve-draft-flow-1")).toBeTruthy(),
    );

    // 4. 确认通过后：批准入口出现
    const approveBtn = view.getByTestId("oral-approve-draft-flow-1");
    expect(approveBtn.textContent).toBe("确认无误，批准");

    // 5. 点击批准
    fireEvent.click(approveBtn);
    await waitFor(() => expect(view.onReload).toHaveBeenCalled());
  });
});
