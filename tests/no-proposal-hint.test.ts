// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel, type OralDecreeRoster } from "@/app/court/[saveId]/characters/oral-decree-panel";
import type { WorkflowDraft } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import { isNoProposalDraft, NO_PROPOSAL_HINT } from "@/lib/workflow/ui";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";

const TEST_ROSTER: OralDecreeRoster = [
  { name: "张居正", post: "内阁首辅" },
  { name: "海瑞", post: "右佥都御史" },
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDraft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    id: "draft-test-1",
    title: "平息倭患经济准备谕",
    oracleText: "着户部与兵部早作经济与战备筹措，稳守东南要津。",
    status: "awaiting_review",
    revision: 1,
    sourceMessageId: "msg-1",
    updatedAt: "2026-11-07T00:00:00.000Z",
    proposalKind: null,
    unverified: false,
    rejectReason: null,
    executed: false,
    executedVersion: null,
    needsActor: false,
    ...overrides,
  };
}

function renderPanel(drafts: WorkflowDraft[]) {
  return render(
    createElement(OralDecreePanel, {
      open: true,
      saveId: SAVE_ID,
      conversationId: "conv-test",
      drafts,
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

describe("口谕草稿无方案平实说明 (C⑮)", () => {
  describe("isNoProposalDraft 纯函数判定", () => {
    it("四字段匹配时返回 true", () => {
      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: null,
          rejectReason: null,
          needsActor: false,
          executed: false,
        }),
      ).toBe(true);

      expect(
        isNoProposalDraft({
          status: "draft",
          proposalKind: null,
          rejectReason: "",
          needsActor: false,
          executed: false,
        }),
      ).toBe(true);
    });

    it("proposalKind 为 undefined（旧缓存/旧接口）时返回 false", () => {
      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: undefined,
          rejectReason: null,
          needsActor: false,
          executed: false,
        }),
      ).toBe(false);
    });

    it("proposalKind 为 edict_open 时返回 false", () => {
      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: "edict_open",
          rejectReason: null,
          needsActor: false,
          executed: false,
        }),
      ).toBe(false);
    });

    it("rejectReason 有值时返回 false", () => {
      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: null,
          rejectReason: "所耗过巨",
          needsActor: false,
          executed: false,
        }),
      ).toBe(false);
    });

    it("needsActor 为 true 或 undefined 时返回 false", () => {
      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: null,
          rejectReason: null,
          needsActor: true,
          executed: false,
        }),
      ).toBe(false);

      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: null,
          rejectReason: null,
          needsActor: undefined,
          executed: false,
        }),
      ).toBe(false);
    });

    it("executed 为 true 或 undefined 时返回 false", () => {
      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: null,
          rejectReason: null,
          needsActor: false,
          executed: true,
        }),
      ).toBe(false);

      expect(
        isNoProposalDraft({
          status: "awaiting_review",
          proposalKind: null,
          rejectReason: null,
          needsActor: false,
          executed: undefined,
        }),
      ).toBe(false);
    });

    it("status 不为 draft 或 awaiting_review 时返回 false", () => {
      expect(
        isNoProposalDraft({
          status: "approved",
          proposalKind: null,
          rejectReason: null,
          needsActor: false,
          executed: false,
        }),
      ).toBe(false);

      expect(
        isNoProposalDraft({
          status: "rejected",
          proposalKind: null,
          rejectReason: null,
          needsActor: false,
          executed: false,
        }),
      ).toBe(false);
    });
  });

  describe("面板界面交互呈现", () => {
    it("四字段组合下显示新说明且无“预览拟执行”和“缺少：proposal”", () => {
      const draft = makeDraft({
        id: "draft-no-prop",
        title: "平息倭患经济准备谕",
        proposalKind: null,
        rejectReason: null,
        needsActor: false,
        executed: false,
        status: "awaiting_review",
      });

      const view = renderPanel([draft]);

      // 1. 不显示“预览拟执行”按钮
      expect(view.queryByTestId("oral-preview-draft-no-prop")).toBeNull();

      // 2. 显示中性色平实说明
      const hint = view.getByTestId("oral-payload-no-proposal-draft-no-prop");
      expect(hint.textContent).toBe(NO_PROPOSAL_HINT);
      expect(hint.className).toContain("text-[var(--color-ink-soft)]");
      expect(hint.className).not.toContain("text-[var(--color-cinnabar)]");

      // 3. 页面容器内绝不包含技术性报错
      expect(view.container.textContent).not.toContain("缺少：proposal");
      expect(view.container.textContent).not.toContain("尚未形成可执行方案");

      // 4. “修改”、“撤回”、“驳回”按钮保持原样
      expect(view.getByRole("button", { name: "修改" })).toBeDefined();
      expect(view.getByRole("button", { name: "撤回" })).toBeDefined();
      expect(view.getByRole("button", { name: "驳回" })).toBeDefined();
    });

    it("rejectReason 有值时仍显示“此决议暂不能由系统执行：…”", () => {
      const draft = makeDraft({
        id: "draft-rejected",
        title: "大修宫室谕",
        proposalKind: null,
        rejectReason: "民力未苏，国帑空匮，引擎拒办",
        needsActor: false,
        executed: false,
        status: "awaiting_review",
      });

      const view = renderPanel([draft]);

      // 1. 不显示“预览拟执行”按钮，也不显示无方案说明
      expect(view.queryByTestId("oral-preview-draft-rejected")).toBeNull();
      expect(view.queryByTestId("oral-payload-no-proposal-draft-rejected")).toBeNull();

      // 2. 显示已有拒绝原因红字
      const rejectedNotice = view.getByTestId("oral-payload-rejected-draft-rejected");
      expect(rejectedNotice.textContent).toBe(
        "此决议暂不能由系统执行：民力未苏，国帑空匮，引擎拒办。可自行在回合里下旨办理。",
      );
      expect(rejectedNotice.className).toContain("text-[var(--color-cinnabar)]");
    });

    it("proposalKind 为 edict_open 时仍显示预览按钮", () => {
      const draft = makeDraft({
        id: "draft-open",
        title: "修太庙谕",
        proposalKind: "edict_open",
        rejectReason: null,
        needsActor: false,
        executed: false,
        status: "awaiting_review",
      });

      const view = renderPanel([draft]);

      // 1. 正常显示“预览拟执行”按钮
      expect(view.getByTestId("oral-preview-draft-open")).toBeDefined();

      // 2. 不显示无方案说明
      expect(view.queryByTestId("oral-payload-no-proposal-draft-open")).toBeNull();
    });

    it("字段缺失（undefined）时保持旧提示", async () => {
      const draft = makeDraft({
        id: "draft-legacy-undefined",
        title: "旧版缓存无字段草稿",
        proposalKind: undefined,
        rejectReason: undefined,
        needsActor: false,
        executed: false,
        status: "awaiting_review",
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith(`/workflow/${draft.id}/payload`)) {
            return jsonResponse(400, {
              ok: false,
              code: 2,
              error: "尚未形成可执行方案：请先确认动作类型与参数，系统不会猜测。（缺少：proposal）",
              data: {
                errorCode: "PAYLOAD_INCOMPLETE",
                missing: ["proposal"],
              },
            });
          }
          return jsonResponse(200, { ok: true, code: 0, data: {} });
        }),
      );

      const view = renderPanel([draft]);

      // 1. proposalKind 为 undefined 时保持旧行为：露出“预览拟执行”按钮，不露出新说明
      const previewBtn = view.getByTestId("oral-preview-draft-legacy-undefined");
      expect(previewBtn).toBeDefined();
      expect(view.queryByTestId("oral-payload-no-proposal-draft-legacy-undefined")).toBeNull();

      // 2. 点击预览拟执行后，触发服务报错展示旧提示
      fireEvent.click(previewBtn);

      await waitFor(() => {
        expect(view.getByTestId("oral-payload-error-draft-legacy-undefined")).toBeDefined();
      });

      expect(
        view.getByTestId("oral-payload-error-draft-legacy-undefined").textContent,
      ).toContain("缺少：proposal");
    });

    it("needsActor 为 true 时仍显示主办人选择器", () => {
      const draft = makeDraft({
        id: "draft-needs-actor",
        title: "缺主办人开放旨意",
        proposalKind: null,
        rejectReason: null,
        needsActor: true,
        executed: false,
        status: "awaiting_review",
      });

      const view = renderPanel([draft]);

      // 1. 显示主办人选择器
      expect(view.getByTestId("oral-actor-select-box-draft-needs-actor")).toBeDefined();
      expect(view.getByTestId("oral-actor-select-draft-needs-actor")).toBeDefined();

      // 2. 不显示无方案说明
      expect(view.queryByTestId("oral-payload-no-proposal-draft-needs-actor")).toBeNull();
    });
  });
});
