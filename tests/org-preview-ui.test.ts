// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OralDecreePanel } from "@/app/court/[saveId]/characters/oral-decree-panel";
import { idempotencyKey } from "@/lib/api";
import { registerOrgLabelForTest } from "@/lib/org-ops/labels";
import type { WorkflowDraft, WorkflowPayloadPreview } from "@/lib/workflow/client";
import { clearOralEditBufferMemory } from "@/lib/workflow/edit-buffers";
import {
  describeOrgPreview,
  formatOrgDraftBadge,
  isNoProposalDraft,
  NO_PROPOSAL_HINT,
} from "@/lib/workflow/ui";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDraft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    id: "draft-org-1",
    title: "总会经营草稿",
    oracleText: "着总会按规程办理经营事项。",
    status: "awaiting_review",
    revision: 1,
    sourceMessageId: null,
    updatedAt: "2026-11-08T00:00:00.000Z",
    proposalKind: "edict_org",
    unverified: false,
    rejectReason: null,
    executed: false,
    executedVersion: null,
    needsActor: false,
    proposal: {
      kind: "edict_org",
      org: "zonghui",
      op: "inject",
    },
    ...overrides,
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

describe("架构分层与纯净依赖守卫 (Client Architecture Guard)", () => {
  it("静态扫描客户端模块可达图，严禁引入服务端/引擎校验与密钥模块", () => {
    const rootFiles = [
      path.resolve(process.cwd(), "src/lib/workflow/ui.ts"),
      path.resolve(process.cwd(), "src/lib/org-ops/labels.ts"),
    ];

    const forbiddenTokens = [
      "argv-whitelist",
      "api-error",
      "redact",
      "@/db",
      "engine-client",
      "node:",
    ];

    const visited = new Set<string>();
    const queue = [...rootFiles];

    const importRegex = /(?:import|export)\s+[\s\S]*?from\s+['"]([^'"]+)['"]/g;
    const dynamicImportRegex = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

    while (queue.length > 0) {
      const currentFile = queue.shift()!;
      if (visited.has(currentFile)) continue;
      visited.add(currentFile);

      const content = fs.readFileSync(currentFile, "utf-8");
      const specifiers: string[] = [];

      for (const match of content.matchAll(importRegex)) {
        if (match[1]) specifiers.push(match[1]);
      }
      for (const match of content.matchAll(dynamicImportRegex)) {
        if (match[1]) specifiers.push(match[1]);
      }

      for (const spec of specifiers) {
        // 1. 检查导入标识符是否直接包含违禁词
        for (const token of forbiddenTokens) {
          expect(
            spec,
            `模块 ${path.relative(process.cwd(), currentFile)} 引入了违禁模块 "${spec}"（包含违禁关键字 "${token}"）`,
          ).not.toContain(token);
        }

        // 2. 解析文件路径继续递归遍历内部依赖
        let resolvedPath: string | null = null;
        if (spec.startsWith("@/")) {
          const relativeSubpath = spec.slice(2);
          resolvedPath = path.resolve(process.cwd(), "src", relativeSubpath);
        } else if (spec.startsWith("./") || spec.startsWith("../")) {
          resolvedPath = path.resolve(path.dirname(currentFile), spec);
        }

        if (resolvedPath) {
          const candidatePaths = [
            resolvedPath,
            `${resolvedPath}.ts`,
            `${resolvedPath}.tsx`,
            path.join(resolvedPath, "index.ts"),
            path.join(resolvedPath, "index.tsx"),
          ];
          const found = candidatePaths.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
          if (found && !visited.has(found)) {
            // 确保解析出来的路径本身也不含违禁目录
            for (const token of ["argv-whitelist", "api-error", "redact", "/db/", "engine-client"]) {
              expect(
                found,
                `客户端可达图解析出服务端路径 ${path.relative(process.cwd(), found)}（包含违禁关键字 "${token}"）`,
              ).not.toContain(token);
            }
            queue.push(found);
          }
        }
      }
    }

    expect(visited.size).toBeGreaterThanOrEqual(2);
  });
});

describe("总会经营组织描述纯函数契约 (describeOrgPreview)", () => {
  it("总会 5 个 op（inject, bid, sell, lease, post）标题与事项解析准确", () => {
    const ops: Array<{
      op: "inject" | "bid" | "sell" | "lease" | "post";
      expectedTitle: string;
      text: string;
      argv: string[];
    }> = [
      {
        op: "inject",
        expectedTitle: "总会·注资",
        text: "总会注资：拨银 100 万两入总会账",
        argv: ["zh", "inject", "100"],
      },
      {
        op: "bid",
        expectedTitle: "总会·竞拍置产",
        text: "总会竞拍置产：竞标 浙江 织造工坊 50 万两（张榜）",
        argv: ["zh", "bid", "织造工坊", "50", "浙江", "工坊", "--post"],
      },
      {
        op: "sell",
        expectedTitle: "总会·卖股",
        text: "总会卖股：转让 10 股 价银 20 万两 认购人 徽商商号",
        argv: ["zh", "sell", "10", "20", "徽商商号"],
      },
      {
        op: "lease",
        expectedTitle: "总会·招租",
        text: "总会招租：资产 A-01 底租 10 万两 分成 20% 承租人 晋商 租期 3 年",
        argv: ["zh", "lease", "A-01", "10", "0.2", "晋商", "3"],
      },
      {
        op: "post",
        expectedTitle: "总会·在拍张榜",
        text: "总会张榜：在拍标的 LOT-99 公告天下",
        argv: ["zh", "post", "LOT-99"],
      },
    ];

    for (const item of ops) {
      const desc = describeOrgPreview(
        {
          kind: "edict",
          argv: item.argv,
          text: item.text,
          trialRun: {
            ok: true,
            rc: 0,
            text: "试跑通过",
            host: "沈知微",
            cosigner: null,
          },
          undoBlocked: true,
        },
        { org: "zonghui", op: item.op },
      );

      expect(desc.title).toBe(item.expectedTitle);
      expect(desc.lines).toEqual([item.text]);
      expect(desc.undoBlocked).toBe(true);
      expect(desc.notes).toContain("预检仅供参考，执行时以当时的总会账为准");
      expect(desc.notes).toContain("批准后此项不可收回");
      expect(desc.canApprove).toBe(true);
    }
  });

  it("主办人与加签人显示：仅在后端带出时展示，没有时不猜测，不留“主办：None”", () => {
    // 1. 只有主办人
    const descWithHost = describeOrgPreview({
      kind: "edict",
      argv: ["zh", "inject", "100"],
      text: "总会注资：拨银 100 万两入总会账",
      trialRun: {
        ok: true,
        rc: 0,
        text: "试跑通过",
        host: "沈知微",
        cosigner: null,
      },
      undoBlocked: true,
    });
    expect(descWithHost.hostLine).toBe("主办：沈知微");
    expect(descWithHost.cosignLine).toBeUndefined();

    // 2. 既有主办人又有加签人
    const descWithCosigner = describeOrgPreview({
      kind: "edict",
      argv: ["zh", "bid", "织造工坊", "50", "浙江", "工坊"],
      text: "总会竞拍置产：竞标 浙江 织造工坊 50 万两",
      trialRun: {
        ok: true,
        rc: 0,
        text: "试跑通过",
        host: "林知夏",
        cosigner: "苏婉诗",
      },
      undoBlocked: true,
    });
    expect(descWithCosigner.hostLine).toBe("主办：林知夏");
    expect(descWithCosigner.cosignLine).toBe("须总裁加签：苏婉诗");

    // 3. 无主办人无加签人（不猜，不显示“主办：None”）
    const descEmpty = describeOrgPreview({
      kind: "edict",
      argv: ["zh", "post", "LOT-1"],
      text: "总会张榜：在拍标的 LOT-1 公告天下",
      trialRun: {
        ok: true,
        rc: 0,
        text: "试跑通过",
        host: null,
        cosigner: null,
      },
      undoBlocked: true,
    });
    expect(descEmpty.hostLine).toBeUndefined();
    expect(descEmpty.cosignLine).toBeUndefined();
  });

  it("试跑拒办：trialTone 为 refused，canApprove 为 false，保留拒办原因", () => {
    const desc = describeOrgPreview({
      kind: "edict",
      argv: ["zh", "inject", "99999999"],
      text: "总会注资：拨银 99999999 万两入总会账",
      trialRun: {
        ok: false,
        rc: 3,
        text: "国库现银不足以注资（缺口 9999 万两）",
        host: "沈知微",
        cosigner: null,
      },
      undoBlocked: true,
    });

    expect(desc.trialTone).toBe("refused");
    expect(desc.canApprove).toBe(false);
    expect(desc.trialLine).toBe("国库现银不足以注资（缺口 9999 万两）");
  });

  it("引擎不可达兜底：trialTone 为 unverified，带未经引擎核对提示与兜底主办", () => {
    const desc = describeOrgPreview({
      kind: "edict",
      argv: ["zh", "lease", "A-01", "10", "0.2", "徽商", "3"],
      text: "总会招租：资产 A-01 底租 10 万两 分成 20% 承租人 徽商 租期 3 年",
      trialRun: {
        ok: false,
        unreachable: true,
        unverified: true,
        text: "引擎不可达（ECONNREFUSED），未经引擎核对",
        host: "沈知微",
        cosigner: null,
      },
      undoBlocked: true,
      notes: ["仅供参考，执行时以当时的总会账为准", "批准后此项不可收回", "未经引擎核对"],
    });

    expect(desc.trialTone).toBe("unverified");
    expect(desc.canApprove).toBe(true);
    expect(desc.trialLine).toBe("引擎不可达（ECONNREFUSED），未经引擎核对");
    expect(desc.notes).toContain("未经引擎核对");
    expect(desc.hostLine).toBe("主办：沈知微");
  });

  it("假组织扩展性验证：注册假组织后，纯函数解析出其组织名与操作名，零组件改动", () => {
    const unregister = registerOrgLabelForTest({
      id: "fake_market",
      name: "西市商行",
      engineVerb: "mkt",
      ops: { trade: "物资交易" },
    });

    try {
      // 1. 通过 proposal.org 与 op 驱动
      const desc1 = describeOrgPreview(
        {
          kind: "edict",
          argv: ["mkt", "trade", "丝绸"],
          text: "西市商行物资交易：采购丝绸 500 匹",
          trialRun: { ok: true, text: "试跑正常", host: "商行掌柜" },
          undoBlocked: true,
        },
        { org: "fake_market", op: "trade" },
      );
      expect(desc1.title).toBe("西市商行·物资交易");
      expect(desc1.hostLine).toBe("主办：商行掌柜");

      // 2. formatOrgDraftBadge 验证
      const badge = formatOrgDraftBadge({
        proposalKind: "edict_org",
        proposal: { org: "fake_market", op: "trade" },
      });
      expect(badge).toBe("西市商行·物资交易");
    } finally {
      unregister();
    }
  });

  it("isNoProposalDraft 安全性验证：edict_org 决不误判为无方案", () => {
    const draft = makeDraft({
      status: "awaiting_review",
      proposalKind: "edict_org",
      rejectReason: null,
      needsActor: false,
      executed: false,
    });
    expect(isNoProposalDraft(draft)).toBe(false);

    // 对比真实无方案草稿
    const noProposalDraft = {
      status: "awaiting_review",
      proposalKind: null,
      rejectReason: null,
      needsActor: false,
      executed: false,
    };
    expect(isNoProposalDraft(noProposalDraft)).toBe(true);
  });
});

describe("总会经营口谕草稿卡片交互与界面验证 (OralDecreePanel)", () => {
  it("草稿列表标识：展示总会·竞拍置产短徽标", () => {
    const draft = makeDraft({
      id: "draft-org-badge-1",
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "bid" },
    });
    const view = renderPanel([draft]);

    const badge = view.getByTestId("oral-org-badge-draft-org-badge-1");
    expect(badge).toBeTruthy();
    expect(badge.textContent).toBe("总会·竞拍置产");
  });

  it("预览卡片展示：事项、主办人、加签人、固定提示、不可收回标识齐全", async () => {
    const previewData: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "bid", "织造工坊", "50", "浙江", "工坊", "--post"],
      text: "总会竞拍置产：竞标 浙江 织造工坊 50 万两（张榜）\n预扣押金 5 万两",
      trialRun: {
        ok: true,
        rc: 0,
        text: "预计竞拍置产登记于总会名下",
        host: "林知夏",
        cosigner: "苏婉诗",
      },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
      host: "林知夏",
      cosigner: "苏婉诗",
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-org-1",
            revision: 1,
            kind: "edict",
            preview: previewData,
            actionPayload: {
              proposal: {
                kind: "edict_org",
                org: "zonghui",
                op: "bid",
              },
            },
            previewPayloadFp: "fp-org-bid-1",
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-org-1",
      title: "竞拍织造工坊谕",
      oracleText: "着总会竞标浙江织造工坊。",
      status: "awaiting_review",
      revision: 1,
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "bid" },
    });

    const view = renderPanel([draft]);
    const previewBtn = view.getByTestId("oral-preview-draft-org-1");
    fireEvent.click(previewBtn);

    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());

    // 标题
    expect(view.getByTestId("oral-org-title").textContent).toBe("总会·竞拍置产");
    // 不可收回徽章
    expect(view.getByTestId("oral-org-undo-blocked-badge").textContent).toBe("不可收回");
    // 事项正文（逐项数额，不省略）
    const matter = view.getByTestId("oral-org-matter");
    expect(matter.textContent).toContain("总会竞拍置产：竞标 浙江 织造工坊 50 万两（张榜）");
    expect(matter.textContent).toContain("预扣押金 5 万两");
    // 主办人与加签人
    expect(view.getByTestId("oral-org-host").textContent).toBe("主办：林知夏");
    expect(view.getByTestId("oral-org-cosigner").textContent).toBe("须总裁加签：苏婉诗");
    // 试跑文字
    expect(view.getByTestId("oral-org-trial-text").textContent).toBe("预计竞拍置产登记于总会名下");
    // 提示
    const notesBox = view.getByTestId("oral-org-notes");
    expect(notesBox.textContent).toContain("预检仅供参考，执行时以当时的总会账为准");
    expect(notesBox.textContent).toContain("批准后此项不可收回");
  });

  it("试跑拒办：醒目色展示、写明原因与修改提示、确认与批准按钮本身均处于 disabled 状态", async () => {
    const previewDataRefused: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "inject", "99999999"],
      text: "总会注资：拨银 99999999 万两入总会账",
      trialRun: {
        ok: false,
        rc: 3,
        text: "国库现银不足以注资（缺口 9999 万两）",
        host: "沈知微",
        cosigner: null,
      },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-org-refused",
            revision: 1,
            kind: "edict",
            preview: previewDataRefused,
            actionPayload: {
              proposal: {
                kind: "edict_org",
                org: "zonghui",
                op: "inject",
              },
            },
            previewPayloadFp: "fp-org-refused",
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-org-refused",
      title: "注资总会谕",
      oracleText: "着国库巨资拨入总会。",
      status: "awaiting_review",
      revision: 1,
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "inject" },
    });

    const view = renderPanel([draft]);
    const previewBtn = view.getByTestId("oral-preview-draft-org-refused");
    fireEvent.click(previewBtn);

    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());

    // 拒办文案与醒目色
    const trialBox = view.getByTestId("oral-org-trial");
    expect(trialBox.className).toContain("text-[var(--color-cinnabar)]");
    expect(view.getByTestId("oral-org-trial-text").textContent).toBe("国库现银不足以注资（缺口 9999 万两）");

    // 修改提示
    const refusedHint = view.getByTestId("oral-org-refused-hint");
    expect(refusedHint.textContent).toBe("可修改旨意后重提");

    // 确认按钮本身在 DOM 上必须是 disabled === true
    const confirmBtn = view.getByTestId("oral-confirm-payload-draft-org-refused") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
  });

  it("试跑拒办守卫：即便持有确认令牌，若试跑结果被拒则批准按钮本身亦必须是 disabled", async () => {
    const previewPass: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "inject", "10"],
      text: "总会注资：拨银 10 万两入总会账",
      trialRun: { ok: true, text: "试跑通过", host: "沈知微" },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
    };

    const previewFail: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "inject", "10"],
      text: "总会注资：拨银 10 万两入总会账",
      trialRun: { ok: false, rc: 3, text: "国库已空无法注资", host: "沈知微" },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-approve-disabled",
            revision: 1,
            kind: "edict",
            preview: previewPass,
            actionPayload: { proposal: { kind: "edict_org", org: "zonghui", op: "inject" } },
            previewPayloadFp: "fp-preview",
          },
        });
      }
      if (url.endsWith("/confirm")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-approve-disabled",
            revision: 1,
            kind: "edict",
            preview: previewFail,
            actionPayload: { proposal: { kind: "edict_org", org: "zonghui", op: "inject" } },
            previewPayloadFp: "fp-repreview",
            confirmationToken: "token-init-ok",
            expiresAt: Date.now() + 600000,
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-approve-disabled",
      title: "注资总会谕",
      oracleText: "着总会注资十万两。",
      status: "awaiting_review",
      revision: 1,
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "inject" },
    });

    const view = renderPanel([draft]);
    // 第一次预览成功
    fireEvent.click(view.getByTestId("oral-preview-draft-approve-disabled"));
    await waitFor(() => expect(view.getByTestId("oral-confirm-payload-draft-approve-disabled")).toBeTruthy());

    // 确认回包中试跑被拒
    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-approve-disabled"));
    await waitFor(() => expect(view.getByTestId("oral-approve-draft-approve-disabled")).toBeTruthy());

    // 验证试跑拒办时，即便持有确认令牌，批准按钮本身在 DOM 上必须是 disabled === true
    const approveBtn = view.getByTestId("oral-approve-draft-approve-disabled") as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
  });

  it("引擎不可达兜底：显示不可达与未经引擎核对提示，主办人显示兜底", async () => {
    const previewData: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "lease", "A-01", "10", "0.2", "徽商", "3"],
      text: "总会招租：资产 A-01 底租 10 万两 分成 20% 承租人 徽商 租期 3 年",
      trialRun: {
        ok: false,
        unreachable: true,
        unverified: true,
        text: "引擎不可达（ECONNREFUSED），未经引擎核对",
        host: "沈知微",
        cosigner: null,
      },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回", "未经引擎核对"],
      host: "沈知微",
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-org-unreachable",
            revision: 1,
            kind: "edict",
            preview: previewData,
            actionPayload: {
              proposal: {
                kind: "edict_org",
                org: "zonghui",
                op: "lease",
              },
            },
            previewPayloadFp: "fp-org-lease",
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-org-unreachable",
      title: "总会招租谕",
      oracleText: "着总会招商出租资产。",
      status: "awaiting_review",
      revision: 1,
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "lease" },
    });

    const view = renderPanel([draft]);
    fireEvent.click(view.getByTestId("oral-preview-draft-org-unreachable"));

    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());

    expect(view.getByTestId("oral-org-trial-text").textContent).toBe("引擎不可达（ECONNREFUSED），未经引擎核对");
    expect(view.getByTestId("oral-org-notes").textContent).toContain("未经引擎核对");
    expect(view.getByTestId("oral-org-host").textContent).toBe("主办：沈知微");
  });

  it("undoBlocked 双处提示：在预览卡片与批准区域均能看到“不可收回”相关字样", async () => {
    const previewData: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "inject", "50"],
      text: "总会注资：拨银 50 万两入总会账",
      trialRun: {
        ok: true,
        rc: 0,
        text: "预计注资后总会现金增加 50 万两",
        host: "沈知微",
        cosigner: null,
      },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
    };

    let confirmCalled = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-org-undoblock",
            revision: 1,
            kind: "edict",
            preview: previewData,
            actionPayload: {
              proposal: {
                kind: "edict_org",
                org: "zonghui",
                op: "inject",
              },
            },
            previewPayloadFp: "fp-undoblock",
          },
        });
      }
      if (url.endsWith("/confirm")) {
        confirmCalled = true;
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-org-undoblock",
            revision: 1,
            kind: "edict",
            preview: previewData,
            actionPayload: {
              proposal: {
                kind: "edict_org",
                org: "zonghui",
                op: "inject",
              },
            },
            previewPayloadFp: "fp-undoblock",
            confirmationToken: "token-undoblock-xyz",
            expiresAt: Date.now() + 600000,
          },
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-org-undoblock",
      title: "总会注资谕",
      oracleText: "着总会注资五十万两。",
      status: "awaiting_review",
      revision: 1,
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "inject" },
    });

    const view = renderPanel([draft]);
    fireEvent.click(view.getByTestId("oral-preview-draft-org-undoblock"));

    await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());

    // 1. 预览卡片里的两处提示（徽章与底部说明）
    expect(view.getByTestId("oral-org-undo-blocked-badge").textContent).toBe("不可收回");
    expect(view.getByTestId("oral-org-notes").textContent).toContain("批准后此项不可收回");

    // 确认拟执行内容
    const confirmBtn = view.getByTestId("oral-confirm-payload-draft-org-undoblock");
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(confirmCalled).toBe(true));

    // 2. 批准区域的红字提示
    await waitFor(() =>
      expect(view.getByTestId("oral-approve-undo-blocked-draft-org-undoblock")).toBeTruthy(),
    );
    const approveUndoBlocked = view.getByTestId("oral-approve-undo-blocked-draft-org-undoblock");
    expect(approveUndoBlocked.textContent).toBe("批准后此项不可收回");
    expect(approveUndoBlocked.className).toContain("text-[var(--color-cinnabar)]");
  });

  it("假组织（fake org）完整界面渲染：注册假组织，卡片完整渲染其名称、操作与事项", async () => {
    const unregister = registerOrgLabelForTest({
      id: "fake_shipping",
      name: "南洋船行",
      engineVerb: "ship",
      ops: { voyage: "远洋启航" },
    });

    try {
      const previewData: WorkflowPayloadPreview = {
        kind: "edict",
        argv: ["ship", "voyage", "马六甲"],
        text: "南洋船行远洋启航：航线 马六甲 船只 3 艘",
        trialRun: {
          ok: true,
          rc: 0,
          text: "试跑正常，预计航行二旬",
          host: "船队总管",
          cosigner: null,
        },
        undoBlocked: true,
        notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
        host: "船队总管",
      };

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/payload")) {
          return json({
            ok: true,
            code: 0,
            data: {
              workflowId: "draft-fake-org",
              revision: 1,
              kind: "edict",
              preview: previewData,
              actionPayload: {
                proposal: {
                  kind: "edict_org",
                  org: "fake_shipping",
                  op: "voyage",
                },
              },
              previewPayloadFp: "fp-fake-ship",
            },
          });
        }
        return json({ ok: false, code: 1, error: "not found" }, 404);
      });
      vi.stubGlobal("fetch", fetchMock);

      const draft = makeDraft({
        id: "draft-fake-org",
        title: "远航南洋谕",
        oracleText: "着南洋船行启航远赴马六甲。",
        status: "awaiting_review",
        revision: 1,
        proposalKind: "edict_org",
        proposal: { org: "fake_shipping", op: "voyage" },
      });

      const view = renderPanel([draft]);

      // 列表短徽章：显示“南洋船行·远洋启航”
      expect(view.getByTestId("oral-org-badge-draft-fake-org").textContent).toBe("南洋船行·远洋启航");

      // 点击预览
      fireEvent.click(view.getByTestId("oral-preview-draft-fake-org"));
      await waitFor(() => expect(view.getByTestId("oral-payload-preview")).toBeTruthy());

      // 预览卡片标题：自动解析为“南洋船行·远洋启航”，零组件改动
      expect(view.getByTestId("oral-org-title").textContent).toBe("南洋船行·远洋启航");
      expect(view.getByTestId("oral-org-matter").textContent).toContain("南洋船行远洋启航：航线 马六甲 船只 3 艘");
      expect(view.getByTestId("oral-org-host").textContent).toBe("主办：船队总管");
      expect(view.getByTestId("oral-org-trial-text").textContent).toBe("试跑正常，预计航行二旬");
    } finally {
      unregister();
    }
  });

  it("真实 idempotencyKey 校验：批准请求携带合法非空且 ≤64 字节的幂等键", async () => {
    let capturedRequest: Request | null = null;

    const previewData: WorkflowPayloadPreview = {
      kind: "edict",
      argv: ["zh", "inject", "10"],
      text: "总会注资：拨银 10 万两入总会账",
      trialRun: {
        ok: true,
        rc: 0,
        text: "试跑通过",
        host: "沈知微",
      },
      undoBlocked: true,
      notes: ["预检仅供参考，执行时以当时的总会账为准", "批准后此项不可收回"],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/payload")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-idempotency",
            revision: 1,
            kind: "edict",
            preview: previewData,
            actionPayload: { proposal: { kind: "edict_org", org: "zonghui", op: "inject" } },
            previewPayloadFp: "fp-idempotency",
          },
        });
      }
      if (url.endsWith("/confirm")) {
        return json({
          ok: true,
          code: 0,
          data: {
            workflowId: "draft-idempotency",
            revision: 1,
            kind: "edict",
            preview: previewData,
            actionPayload: { proposal: { kind: "edict_org", org: "zonghui", op: "inject" } },
            previewPayloadFp: "fp-idempotency",
            confirmationToken: "token-idempotency-123",
            expiresAt: Date.now() + 600000,
          },
        });
      }
      if (url.endsWith("/review")) {
        capturedRequest = new Request(url.startsWith("http") ? url : `http://localhost${url}`, init);
        return json({
          ok: true,
          code: 0,
          data: makeDraft({
            id: "draft-idempotency",
            status: "approved",
            revision: 2,
          }),
        });
      }
      return json({ ok: false, code: 1, error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const draft = makeDraft({
      id: "draft-idempotency",
      title: "注资总会谕",
      oracleText: "着总会注资十万两。",
      status: "awaiting_review",
      revision: 1,
      proposalKind: "edict_org",
      proposal: { org: "zonghui", op: "inject" },
    });

    const view = renderPanel([draft]);
    fireEvent.click(view.getByTestId("oral-preview-draft-idempotency"));
    await waitFor(() => expect(view.getByTestId("oral-confirm-payload-draft-idempotency")).toBeTruthy());

    fireEvent.click(view.getByTestId("oral-confirm-payload-draft-idempotency"));
    await waitFor(() => expect(view.getByTestId("oral-approve-draft-idempotency")).toBeTruthy());

    fireEvent.click(view.getByTestId("oral-approve-draft-idempotency"));
    await waitFor(() => expect(capturedRequest).not.toBeNull());

    // 使用真实 @/lib/api 的 idempotencyKey 纯函数进行严格校验
    const validatedKey = idempotencyKey(capturedRequest!);
    expect(validatedKey).not.toBeNull();
    expect(typeof validatedKey).toBe("string");
    expect(validatedKey!.length).toBeGreaterThan(0);
    expect(validatedKey!.length).toBeLessThanOrEqual(64);
  });
});
