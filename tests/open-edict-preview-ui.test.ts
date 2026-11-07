// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import type { WorkflowDraft, WorkflowPayloadPreview } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import { approvedDraftNotice, executionSuccessNotice, formatOpenOpHuman } from "@/lib/workflow/ui";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDraft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    id: "draft-default-1",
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
    ...overrides,
  };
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

describe("开放旨意口谕草稿界面展示与执行流", () => {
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
            previewPayloadFp: "fp-open-1",
            estimate: previewData.estimate,
            estimateVersion: previewData.estimateVersion,
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-open-1",
      title: "修缮太庙谕",
      oracleText: "太庙年久失修，着工部从太仓支银三十万两速行修葺。",
      status: "awaiting_review",
      revision: 2,
    });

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
            actionPayload: {
              proposal: {
                kind: "edict_open",
                plan: { title: "极端世外大计", ops: [{ op: "project", name: "改制" }] },
              },
            },
            previewPayloadFp: "fp-extreme-1",
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-extreme-1",
      title: "极端世外大计",
      oracleText: "变法改制，封禅求仙。",
      status: "awaiting_review",
      revision: 1,
    });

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

  it("R3三个展示：unverified标、proposalKind为null有rejectReason替换红字并隐藏按钮、proposalKind为null无原因保持原提示", async () => {
    // 1. unverified 标展示
    const unverifiedDraft = makeDraft({
      id: "draft-unverified-1",
      title: "待校验口谕",
      oracleText: "起草时引擎不可达",
      unverified: true,
    });
    const normalDraft = makeDraft({
      id: "draft-normal-1",
      title: "已校验口谕",
      oracleText: "起草时校验正常",
      unverified: false,
    });

    const viewUnverified = renderPanel([unverifiedDraft, normalDraft]);
    const badge = viewUnverified.getByTestId("oral-unverified-draft-unverified-1");
    expect(badge.textContent).toBe("未校验");
    expect(viewUnverified.queryByTestId("oral-unverified-draft-normal-1")).toBeNull();
    cleanup();

    // 2. proposalKind === null 且有 rejectReason：替换红字并隐藏按钮
    const rejectedDraft = makeDraft({
      id: "draft-rejected-1",
      title: "被拒决议草稿",
      oracleText: "免天下赋税三年",
      proposalKind: null,
      rejectReason: "所耗过巨，国库空虚无从施行",
    });

    const viewRejected = renderPanel([rejectedDraft]);
    expect(viewRejected.queryByTestId("oral-preview-draft-rejected-1")).toBeNull();
    const rejectedNotice = viewRejected.getByTestId("oral-payload-rejected-draft-rejected-1");
    expect(rejectedNotice.textContent).toBe(
      "此决议暂不能由系统执行：所耗过巨，国库空虚无从施行。可自行在回合里下旨办理。",
    );
    expect(viewRejected.container.textContent).not.toContain("缺少：proposal");
    cleanup();

    // 3. proposalKind === null 且无 rejectReason：保持原提示与预览按钮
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

    const draftWithoutProposal = makeDraft({
      id: "draft-no-prop-1",
      title: "普通无提案草稿",
      oracleText: "随口一说并无提案",
      proposalKind: null,
      rejectReason: null,
    });

    const viewNoProp = renderPanel([draftWithoutProposal]);
    const previewBtn = viewNoProp.getByTestId("oral-preview-draft-no-prop-1");
    expect(previewBtn).toBeTruthy();
    expect(viewNoProp.container.textContent).toContain("待御览（先预览并确认拟执行内容，再批准）。");

    fireEvent.click(previewBtn);
    await waitFor(() =>
      expect(viewNoProp.getByTestId("oral-payload-error-draft-no-prop-1")).toBeTruthy(),
    );
    expect(viewNoProp.getByTestId("oral-payload-error-draft-no-prop-1").textContent).toContain(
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

    const draft = makeDraft({
      id: "draft-invalid-1",
      title: "白得之利草稿",
      oracleText: "无本生利十万两",
      status: "awaiting_review",
      revision: 1,
    });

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

  it("R2两种文案：未执行显示“已御览，尚未执行”，真正执行成功显示“已办结”与pendingNotice两种提示", () => {
    // 纯函数逻辑验证
    expect(approvedDraftNotice({ executed: false })).toBe("已御览，尚未执行");
    expect(approvedDraftNotice({ executed: true, executedVersion: 108 })).toBe(
      "已执行（存档版本 108）",
    );
    expect(executionSuccessNotice("待廷议")).toBe(
      "已受理，待廷议：世界已写入，后续由圣裁决定",
    );
    expect(executionSuccessNotice("待票拟")).toBe(
      "已受理，待票拟：世界已写入，后续由圣裁决定",
    );
    expect(executionSuccessNotice(undefined)).toBe("已办结");
    expect(executionSuccessNotice(null)).toBe("已办结");

    // 草稿未执行时的卡片展示验证：必须显示“已御览，尚未执行”，绝不能预先显示“已办结”
    const unexecutedDraft = makeDraft({
      id: "draft-approved-unexecuted",
      title: "已御览未执行旨意",
      status: "approved",
      executed: false,
    });

    const view = renderPanel([unexecutedDraft]);
    const card = view.getByTestId("oral-approved-draft-approved-unexecuted");
    expect(card.textContent).toContain("已御览，尚未执行");
    expect(card.textContent).not.toContain("已办结");
  });

  it("R4按钮显隐：未执行显示下旨执行按钮，已执行不再显示按钮", () => {
    const unexecutedDraft = makeDraft({
      id: "draft-not-exec",
      title: "待执行草稿",
      status: "approved",
      executed: false,
    });
    const executedDraft = makeDraft({
      id: "draft-already-exec",
      title: "已执行草稿",
      status: "approved",
      executed: true,
      executedVersion: 99,
    });

    const view = renderPanel([unexecutedDraft, executedDraft]);

    // 未执行草稿：显示“下旨执行”按钮
    const execBtn = view.getByTestId("oral-execute-draft-not-exec");
    expect(execBtn).toBeTruthy();
    expect(execBtn.textContent).toBe("下旨执行");

    // 已执行草稿：不再显示按钮，显示“已执行（存档版本 99）”
    expect(view.queryByTestId("oral-execute-draft-already-exec")).toBeNull();
    const executedText = view.getByTestId("oral-executed-draft-already-exec");
    expect(executedText.textContent).toBe("已执行（存档版本 99）");
  });

  it("R4进行中禁用与防连点", async () => {
    let resolveExecute!: (res: Response) => void;
    const executePromise = new Promise<Response>((resolve) => {
      resolveExecute = resolve;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/execute")) {
        return executePromise;
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-inflight-1",
      title: "执行中防连点草稿",
      status: "approved",
      revision: 2,
      executed: false,
    });

    const view = renderPanel([draft]);
    const execBtn = view.getByTestId("oral-execute-draft-inflight-1");
    expect(execBtn).toBeTruthy();

    // 第一次点击：发起执行
    fireEvent.click(execBtn);

    // 按钮变为进行中，且处于 disabled 状态
    await waitFor(() => {
      expect(execBtn.getAttribute("disabled")).not.toBeNull();
      expect(execBtn.textContent).toBe("执行中…");
    });

    // 再次点击（连点测试）：不得重复发起 fetch
    fireEvent.click(execBtn);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 完成请求
    resolveExecute(
      json({
        ok: true,
        code: 0,
        data: {
          replayed: false,
          workflow: { ...draft, revision: 3, executed: true, executedVersion: 101 },
          execution: { code: 0, persisted: true, version: 101 },
        },
      }),
    );

    await waitFor(() => {
      expect(view.getByTestId("oral-execution-notice-draft-inflight-1").textContent).toBe("已办结");
    });
  });

  it("R4成功两种文案：执行成功按响应展示两种文案并刷新列表", async () => {
    // 1. pendingNotice 为“待廷议”
    const tingyiFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/execute")) {
        return json({
          ok: true,
          code: 0,
          data: {
            replayed: false,
            workflow: makeDraft({ id: "draft-tingyi", status: "approved", executed: true, executedVersion: 201 }),
            execution: { code: 0, persisted: true, version: 201, pendingNotice: "待廷议" },
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", tingyiFetchMock);

    const tingyiDraft = makeDraft({
      id: "draft-tingyi",
      title: "重大国策待廷议",
      status: "approved",
      executed: false,
    });

    const viewTingyi = renderPanel([tingyiDraft]);
    fireEvent.click(viewTingyi.getByTestId("oral-execute-draft-tingyi"));

    await waitFor(() => {
      expect(viewTingyi.getByTestId("oral-execution-notice-draft-tingyi").textContent).toBe(
        "已受理，待廷议：世界已写入，后续由圣裁决定",
      );
      expect(viewTingyi.onReload).toHaveBeenCalled();
    });
    cleanup();

    // 2. pendingNotice 为“待票拟”
    const piaoniFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/execute")) {
        return json({
          ok: true,
          code: 0,
          data: {
            replayed: false,
            workflow: makeDraft({ id: "draft-piaoni", status: "approved", executed: true, executedVersion: 202 }),
            execution: { code: 0, persisted: true, version: 202, pendingNotice: "待票拟" },
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", piaoniFetchMock);

    const piaoniDraft = makeDraft({
      id: "draft-piaoni",
      title: "重大国策待票拟",
      status: "approved",
      executed: false,
    });

    const viewPiaoni = renderPanel([piaoniDraft]);
    fireEvent.click(viewPiaoni.getByTestId("oral-execute-draft-piaoni"));

    await waitFor(() => {
      expect(viewPiaoni.getByTestId("oral-execution-notice-draft-piaoni").textContent).toBe(
        "已受理，待票拟：世界已写入，后续由圣裁决定",
      );
      expect(viewPiaoni.onReload).toHaveBeenCalled();
    });
    cleanup();

    // 3. 无 pendingNotice，显示“已办结”
    const normalFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/execute")) {
        return json({
          ok: true,
          code: 0,
          data: {
            replayed: false,
            workflow: makeDraft({ id: "draft-normal-exec", status: "approved", executed: true, executedVersion: 203 }),
            execution: { code: 0, persisted: true, version: 203 },
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", normalFetchMock);

    const normalDraft = makeDraft({
      id: "draft-normal-exec",
      title: "普通政务直接执行",
      status: "approved",
      executed: false,
    });

    const viewNormal = renderPanel([normalDraft]);
    fireEvent.click(viewNormal.getByTestId("oral-execute-draft-normal-exec"));

    await waitFor(() => {
      expect(viewNormal.getByTestId("oral-execution-notice-draft-normal-exec").textContent).toBe(
        "已办结",
      );
      expect(viewNormal.onReload).toHaveBeenCalled();
    });
  });

  it("R4失败保留界面，409在途提示请稍候重试", async () => {
    // 1. 普通执行失败：展示服务端原因，保留已有卡片界面
    const failFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/execute")) {
        return json({ ok: false, code: 2, error: "国库白银不足，无法支拨" }, 400);
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", failFetchMock);

    const draftFail = makeDraft({
      id: "draft-exec-fail",
      title: "国库不足草稿",
      status: "approved",
      executed: false,
    });

    const viewFail = renderPanel([draftFail]);
    fireEvent.click(viewFail.getByTestId("oral-execute-draft-exec-fail"));

    await waitFor(() => {
      expect(viewFail.getByTestId("oral-execute-error-draft-exec-fail").textContent).toBe(
        "国库白银不足，无法支拨",
      );
    });
    // 界面与执行按钮仍然保留，方便玩家重试或核对
    expect(viewFail.getByTestId("oral-execute-draft-exec-fail")).toBeTruthy();
    cleanup();

    // 2. 409 在途：提示“请稍候重试”
    const pending409FetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/execute")) {
        return json({ ok: false, code: 3, error: "同键在途执行中" }, 409);
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", pending409FetchMock);

    const draft409 = makeDraft({
      id: "draft-exec-409",
      title: "同键在途草稿",
      status: "approved",
      executed: false,
    });

    const view409 = renderPanel([draft409]);
    fireEvent.click(view409.getByTestId("oral-execute-draft-exec-409"));

    await waitFor(() => {
      expect(view409.getByTestId("oral-execute-error-draft-exec-409").textContent).toBe(
        "请稍候重试",
      );
    });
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

    const draft = makeDraft({
      id: "draft-flow-1",
      title: "修缮太庙流程测试",
      oracleText: "太庙修缮",
      status: "awaiting_review",
      revision: 2,
    });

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
